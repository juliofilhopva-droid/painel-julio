import express from 'express';
import fetch from 'node-fetch';
import Anthropic from '@anthropic-ai/sdk';
import fs from 'fs/promises';
import path from 'path';

const app = express();
app.use(express.json());

const {
  META_VERIFY_TOKEN,
  META_ACCESS_TOKEN,
  META_PHONE_NUMBER_ID,
  ANTHROPIC_API_KEY,
  ASSEMBLYAI_API_KEY,
} = process.env;

const anthropic = new Anthropic({ apiKey: ANTHROPIC_API_KEY });
const GASTOS_FILE = path.resolve('gastos.json');

// ── Storage helpers ──────────────────────────────────────────────────────────

async function loadGastos() {
  try {
    const raw = await fs.readFile(GASTOS_FILE, 'utf8');
    return JSON.parse(raw);
  } catch {
    return [];
  }
}

async function saveGastos(gastos) {
  await fs.writeFile(GASTOS_FILE, JSON.stringify(gastos, null, 2));
}

// ── WhatsApp helpers ──────────────────────────────────────────────────────────

async function sendWhatsAppText(to, text) {
  await fetch(
    `https://graph.facebook.com/v19.0/${META_PHONE_NUMBER_ID}/messages`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${META_ACCESS_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to,
        type: 'text',
        text: { body: text },
      }),
    }
  );
}

async function downloadMedia(mediaId) {
  const metaRes = await fetch(
    `https://graph.facebook.com/v19.0/${mediaId}`,
    { headers: { Authorization: `Bearer ${META_ACCESS_TOKEN}` } }
  );
  const { url, mime_type } = await metaRes.json();

  const mediaRes = await fetch(url, {
    headers: { Authorization: `Bearer ${META_ACCESS_TOKEN}` },
  });
  const buffer = Buffer.from(await mediaRes.arrayBuffer());
  return { buffer, mimeType: mime_type };
}

// ── Audio transcription (AssemblyAI, optional) ───────────────────────────────

async function transcribeAudio(buffer, mimeType) {
  if (!ASSEMBLYAI_API_KEY) return null;

  const uploadRes = await fetch('https://api.assemblyai.com/v2/upload', {
    method: 'POST',
    headers: { authorization: ASSEMBLYAI_API_KEY },
    body: buffer,
  });
  const { upload_url } = await uploadRes.json();

  const transcriptRes = await fetch('https://api.assemblyai.com/v2/transcript', {
    method: 'POST',
    headers: {
      authorization: ASSEMBLYAI_API_KEY,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ audio_url: upload_url, language_code: 'pt' }),
  });
  const { id } = await transcriptRes.json();

  // Poll until done
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 3000));
    const pollRes = await fetch(`https://api.assemblyai.com/v2/transcript/${id}`, {
      headers: { authorization: ASSEMBLYAI_API_KEY },
    });
    const data = await pollRes.json();
    if (data.status === 'completed') return data.text;
    if (data.status === 'error') return null;
  }
  return null;
}

// ── Anthropic classification ──────────────────────────────────────────────────

const SYSTEM_PROMPT = `Você é um assistente financeiro pessoal. Analise o gasto descrito e:

1. Classifique como UMA das opções:
   - NECESSARIO: gasto essencial (moradia, alimentação básica, saúde, transporte necessário)
   - DIZIMO_OFERTA: dízimo ou oferta para a igreja
   - EVITAVEL: gasto não essencial que poderia ser evitado ou reduzido

2. Extraia: valor (número), descrição curta, categoria

3. Aplique mentalmente:
   - Regra do DÉFICIT PRIMEIRO: se há déficit, qualquer gasto EVITAVEL é prioritário para cortar
   - Método AVALANCHE: dívidas com maior juros devem ser quitadas primeiro

Responda SEMPRE neste formato JSON (sem markdown):
{"classificacao":"NECESSARIO|DIZIMO_OFERTA|EVITAVEL","valor":0.00,"descricao":"...","alerta":"mensagem curta de orientação financeira"}`;

async function classifySpending(text, imageBase64, imageMimeType) {
  const userContent = [];

  if (imageBase64) {
    userContent.push({
      type: 'image',
      source: { type: 'base64', media_type: imageMimeType, data: imageBase64 },
    });
  }

  userContent.push({ type: 'text', text: text || 'Analise a imagem acima.' });

  const response = await anthropic.messages.create({
    model: 'claude-sonnet-4-6',
    max_tokens: 512,
    system: SYSTEM_PROMPT,
    messages: [{ role: 'user', content: userContent }],
  });

  try {
    return JSON.parse(response.content[0].text);
  } catch {
    return { classificacao: 'EVITAVEL', valor: 0, descricao: text, alerta: response.content[0].text };
  }
}

// ── Summary / analysis command ────────────────────────────────────────────────

async function buildSummary() {
  const gastos = await loadGastos();
  if (gastos.length === 0) return 'Nenhum gasto registrado ainda.';

  const totals = { NECESSARIO: 0, DIZIMO_OFERTA: 0, EVITAVEL: 0 };
  for (const g of gastos) totals[g.classificacao] = (totals[g.classificacao] || 0) + g.valor;

  const total = totals.NECESSARIO + totals.DIZIMO_OFERTA + totals.EVITAVEL;

  const summaryPrompt = `Gastos registrados:\n- Necessários: R$ ${totals.NECESSARIO.toFixed(2)}\n- Dízimo/Oferta: R$ ${totals.DIZIMO_OFERTA.toFixed(2)}\n- Evitáveis: R$ ${totals.EVITAVEL.toFixed(2)}\n- Total: R$ ${total.toFixed(2)}\n\nDê uma análise financeira curta (máx 3 frases) usando a regra do déficit primeiro e método avalanche, com um conselho prático.`;

  const response = await anthropic.messages.create({
    model: 'claude-sonnet-4-6',
    max_tokens: 300,
    messages: [{ role: 'user', content: summaryPrompt }],
  });

  return (
    `📊 *Resumo financeiro*\n` +
    `✅ Necessários: R$ ${totals.NECESSARIO.toFixed(2)}\n` +
    `🙏 Dízimo/Oferta: R$ ${totals.DIZIMO_OFERTA.toFixed(2)}\n` +
    `⚠️ Evitáveis: R$ ${totals.EVITAVEL.toFixed(2)}\n` +
    `💰 Total: R$ ${total.toFixed(2)}\n\n` +
    response.content[0].text
  );
}

// ── Message processor ─────────────────────────────────────────────────────────

async function processMessage(from, msgType, message) {
  let text = null;
  let imageBase64 = null;
  let imageMimeType = null;

  if (msgType === 'text') {
    text = message.text?.body?.trim();
  } else if (msgType === 'image') {
    const { buffer, mimeType } = await downloadMedia(message.image.id);
    imageBase64 = buffer.toString('base64');
    imageMimeType = mimeType;
    text = message.image?.caption || null;
  } else if (msgType === 'audio' || msgType === 'voice') {
    const { buffer, mimeType } = await downloadMedia(
      (message.audio || message.voice).id
    );
    if (ASSEMBLYAI_API_KEY) {
      text = await transcribeAudio(buffer, mimeType);
      if (!text) {
        await sendWhatsAppText(from, 'Não consegui transcrever o áudio. Envie como texto.');
        return;
      }
    } else {
      await sendWhatsAppText(from, 'Transcrição de áudio não configurada. Envie como texto.');
      return;
    }
  } else {
    await sendWhatsAppText(from, 'Tipo de mensagem não suportado. Envie texto, imagem ou áudio.');
    return;
  }

  // Check for summary/analysis command
  const lower = (text || '').toLowerCase();
  if (lower === 'resumo' || lower === 'análise' || lower === 'analise') {
    const summary = await buildSummary();
    await sendWhatsAppText(from, summary);
    return;
  }

  // Classify spending
  const result = await classifySpending(text, imageBase64, imageMimeType);

  // Persist
  if (result.valor > 0) {
    const gastos = await loadGastos();
    gastos.push({
      ...result,
      data: new Date().toISOString(),
      de: from,
    });
    await saveGastos(gastos);
  }

  const emoji = { NECESSARIO: '✅', DIZIMO_OFERTA: '🙏', EVITAVEL: '⚠️' }[result.classificacao] || '📌';
  const reply =
    `${emoji} *${result.classificacao}*\n` +
    `📝 ${result.descricao}\n` +
    (result.valor > 0 ? `💰 R$ ${Number(result.valor).toFixed(2)}\n` : '') +
    `\n💡 ${result.alerta}`;

  await sendWhatsAppText(from, reply);
}

// ── Webhook routes ────────────────────────────────────────────────────────────

app.get('/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && token === META_VERIFY_TOKEN) {
    res.status(200).send(challenge);
  } else {
    res.sendStatus(403);
  }
});

app.post('/webhook', async (req, res) => {
  res.sendStatus(200); // Acknowledge immediately

  try {
    const entry = req.body?.entry?.[0];
    const change = entry?.changes?.[0];
    const value = change?.value;
    const messages = value?.messages;

    if (!messages?.length) return;

    const message = messages[0];
    const from = message.from;
    const msgType = message.type;

    await processMessage(from, msgType, message);
  } catch (err) {
    console.error('Error processing webhook:', err);
  }
});

// ── Start ─────────────────────────────────────────────────────────────────────

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
