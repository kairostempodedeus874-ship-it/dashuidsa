import { makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, downloadMediaMessage } from "@whiskeysockets/baileys";
import express from "express";
import cors from "cors";
import FormData from "form-data";
import multer from "multer";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ---- Railway: data dir persistente ----
const dataDir = process.env.DATA_DIR || __dirname;
const authDir = path.join(dataDir, "auth_info");
const mediaFolder = path.join(dataDir, "media");

// Garante que pastas existam
for (const dir of [authDir, mediaFolder]) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
    console.log("[INIT] Pasta criada:", dir);
  }
}

const PORT = process.env.PORT || 3001;

const app = express();
app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

// Multer config for file uploads
const storage = multer.diskStorage({
  destination: mediaFolder,
  filename: (req, file, cb) => {
    const safeName = Buffer.from(file.originalname, "latin1").toString("utf8").replace(/[^a-zA-Z0-9._-]/g, "_");
    cb(null, Date.now() + "_" + safeName);
  },
});
const upload = multer({ storage, limits: { fileSize: 50 * 1024 * 1024 } });

let sock = null;
let connectionState = "disconnected";
let currentQR = null;
let currentPairingCode = null;
let connectedPhone = null;
let messageQueue = [];
let isProcessing = false;
let manualDisconnect = false;

// ---- Conversation Memory ----
const conversationsFile = path.join(dataDir, "conversations.json");
let conversations = {};
if (fs.existsSync(conversationsFile)) {
  try { conversations = JSON.parse(fs.readFileSync(conversationsFile, "utf8")); } catch { conversations = {}; }
}

// ---- Lead Service State ----
const leadStateFile = path.join(dataDir, "lead_service_state.json");
let leadServiceStates = {}; // { phone: { step: number, completed: boolean, name: string|null, startedAt: number } }
if (fs.existsSync(leadStateFile)) {
  try { leadServiceStates = JSON.parse(fs.readFileSync(leadStateFile, "utf8")); } catch { leadServiceStates = {}; }
}

function saveLeadStates() {
  try { fs.writeFileSync(leadStateFile, JSON.stringify(leadServiceStates, null, 2), "utf8"); } catch {}
}

// ---- Lead Service Config ----
let leadServiceConfig = {
  enabled: false,
  triggerKeyword: "",
  steps: [],
  finalMessage: "",
  finalMessage2: "",
};

function saveConversations() {
  try { fs.writeFileSync(conversationsFile, JSON.stringify(conversations, null, 2), "utf8"); } catch {}
}

function addToConversation(phone, role, content) {
  const number = phone.replace("@s.whatsapp.net", "").replace("@g.us", "");
  if (!conversations[number]) conversations[number] = [];
  if (conversations[number].length >= 100) conversations[number] = conversations[number].slice(-80);
  conversations[number].push({ role, content, timestamp: Date.now() });
  saveConversations();
}

function extractName(msgs) {
  for (const m of msgs) {
    if (m.role === "user") {
      const patterns = [
        /meu nome [\u00e9e] ([A-Z][a-z]+)/i,
        /me chamo ([A-Z][a-z]+)/i,
        /sou ([A-Z][a-z]+)/i,
        /aqui [\u00e9e] ([A-Z][a-z]+)/i,
        /([A-Z][a-z]+) (?:aqui|falando)/i,
      ];
      for (const p of patterns) {
        const match = m.content.match(p);
        if (match) return match[1];
      }
    }
  }
  return null;
}

// ---- Auto-reply AI ----
let autoReplyConfig = {
  enabled: false,
  apiKey: "",
  systemPrompt: "Voc\u00ea \u00e9 um assistente virtual da WZCobran\u00e7a. Responda de forma educada e profissional.\n\nQuando relevante, voc\u00ea pode solicitar o envio de m\u00eddias usando:\n[IMG:nome-arquivo.jpg] para enviar uma imagem\n[VID:nome-arquivo.mp4] para enviar um v\u00eddeo\nColoque o comando em uma linha separada.",
};

// ---- WhatsApp Connection ----

async function startWhatsApp() {
  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  const { version } = await fetchLatestBaileysVersion();

  sock = makeWASocket({
    version,
    auth: state,
    printQRInTerminal: false,
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      currentQR = qr;
      currentPairingCode = null;
      connectionState = "qr";
    }

    if (connection === "open") {
      connectionState = "connected";
      currentQR = null;
      currentPairingCode = null;
      connectedPhone = sock.user?.id?.split(":")[0] || null;
      manualDisconnect = false;
      processQueue();
    }

    if (connection === "close") {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      if (statusCode === DisconnectReason.loggedOut) {
        connectionState = "disconnected";
        currentQR = null;
        currentPairingCode = null;
        connectedPhone = null;
        manualDisconnect = false;
        console.log("[CONEXAO] Sessao expirada - faca login novamente");
      } else if (manualDisconnect) {
        connectionState = "disconnected";
        console.log("[CONEXAO] Desconectado manualmente - credenciais preservadas");
      } else {
        connectionState = "connecting";
        console.log("[CONEXAO] Conexao fechada, tentando reconectar...");
        startWhatsApp();
      }
    }
  });

  // ---- AI Auto-Reply: Listen for incoming messages ----
  sock.ev.on("messages.upsert", async ({ messages }) => {
    for (const msg of messages) {
      if (msg.key.fromMe) continue;
      if (!msg.message) continue;

      const userJid = msg.key.remoteJid;
      const phoneNumber = userJid.replace("@s.whatsapp.net", "").replace("@g.us", "");

      // ---- LEAD SERVICE MODE: intercepta tudo ----
      if (leadServiceConfig.enabled && leadServiceConfig.triggerKeyword) {
        await handleLeadServiceMessage(msg, userJid, phoneNumber);
        continue; // Não processa via AI normal
      }

      // ---- Normal AI auto-reply (só roda se lead service estiver OFF) ----
      if (!autoReplyConfig.enabled || !autoReplyConfig.apiKey) continue;

      // ---- AUDIO: transcribe with Whisper ----
      if (msg.message.audioMessage) {
        console.log("\n[AUDIO RECEBIDO] De:", userJid);
        try {
          const audioBuffer = await downloadMediaMessage(msg, "buffer", {});
          console.log("[AUDIO] Tamanho:", (audioBuffer.length / 1024).toFixed(1), "KB");

          const form = new FormData();
          form.append("file", audioBuffer, { filename: "audio.ogg", contentType: "audio/ogg" });
          form.append("model", "whisper-1");
          form.append("language", "pt");

          const whisperRes = await fetch("https://api.openai.com/v1/audio/transcriptions", {
            method: "POST",
            headers: {
              "Authorization": "Bearer " + autoReplyConfig.apiKey,
              ...form.getHeaders(),
            },
            body: form,
          });

          if (!whisperRes.ok) {
            const errText = await whisperRes.text();
            console.error("[WHISPER ERRO]:", whisperRes.status, errText);
            continue;
          }

          const whisperData = await whisperRes.json();
          const transcribed = whisperData.text || "";
          console.log("[WHISPER TRANSCREVEU]:", transcribed);

          if (transcribed.trim()) {
            addToConversation(userJid, "user", "[ÁUDIO]: " + transcribed);
            const aiResponse = await callOpenAI("[O cliente enviou um áudio dizendo]: " + transcribed, userJid);
            addToConversation(userJid, "assistant", aiResponse);
            await processAiResponse(userJid, aiResponse);
          }
        } catch (err) {
          console.error("[ERRO AUDIO]:", err.message);
        }
        continue;
      }

      // ---- TEXT: get text content ----
      const textContent =
        msg.message.conversation ||
        msg.message.extendedTextMessage?.text ||
        msg.message.imageMessage?.caption ||
        msg.message.videoMessage?.caption ||
        "";

      if (!textContent || textContent.trim().length === 0) continue;

      console.log("\n[MENSAGEM RECEBIDA] De:", userJid, "| Texto:", textContent.substring(0, 80));

      // Store user message in conversation history
      addToConversation(userJid, "user", textContent);

      try {
        const aiResponse = await callOpenAI(textContent, userJid);
        // Store AI response in conversation history
        addToConversation(userJid, "assistant", aiResponse);
        await processAiResponse(userJid, aiResponse);
      } catch (err) {
        console.error("[ERRO IA]:", err.message);
      }
    }
  });
}

// ---- OpenAI GPT Call ----
async function callOpenAI(userMessage, userPhone) {
  // Build conversation history (last 20 messages)
  const number = userPhone ? userPhone.replace("@s.whatsapp.net", "").replace("@g.us", "") : "";
  const history = number && conversations[number] ? conversations[number].slice(-20) : [];
  
  const messages = [
    { role: "system", content: autoReplyConfig.systemPrompt },
    ...history.map(h => ({ role: h.role, content: h.content })),
    { role: "user", content: userMessage },
  ];
  
  console.log("[IA] Contexto: " + history.length + " mensagens anteriores");
  
  const response = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": "Bearer " + autoReplyConfig.apiKey,
    },
    body: JSON.stringify({
      model: "gpt-4o-mini",
      messages: messages,
      max_tokens: 500,
      temperature: 0.7,
    }),
  });

  if (!response.ok) {
    const errBody = await response.text();
    throw new Error("OpenAI API error " + response.status + ": " + errBody);
  }

  const data = await response.json();
  return data.choices?.[0]?.message?.content || "";
}

// ---- Process AI response (handles media commands + second message) ----
async function processAiResponse(userJid, response) {
  if (!response || !response.trim()) return;

  // ---- Split: check for SEGUNDA MENSAGEM delimiter (multiple variants) ----
  const delimiters = [
    /---SEGUNDA[\s]*_*MENSAGEM[\s]*_*---/i,
    /---SEGUNDA_MENSAGEM---/i,
    /\n---SEGUNDA MENSAGEM---\n/i,
    /\n\nSEGUNDA MENSAGEM:\n/i,
  ];

  let firstPart = response;
  let secondPart = null;

  for (const delim of delimiters) {
    const parts = firstPart.split(delim);
    if (parts.length > 1) {
      firstPart = parts[0].trim();
      secondPart = parts.slice(1).join(" ").trim();
      break;
    }
  }

  console.log("[IA] Resposta completa:", response.substring(0, 150));
  if (secondPart) console.log("[IA] Segunda mensagem detectada:", secondPart.substring(0, 80));

  // Send first message
  await sendSingleResponse(userJid, firstPart);

  // Send second message after delay (if present)
  if (secondPart && secondPart.length > 0) {
    console.log("[IA] Enviando segunda mensagem em 2s...");
    await delay(2000);
    await sendSingleResponse(userJid, secondPart);
  }
}

// ---- LEAD SERVICE: Handle message when lead service mode is active ----
async function handleLeadServiceMessage(msg, userJid, phoneNumber) {
  const keyword = leadServiceConfig.triggerKeyword.trim().toUpperCase();
  const state = leadServiceStates[phoneNumber];

  // ---- Get text content ----
  let textContent = "";
  if (msg.message.conversation) textContent = msg.message.conversation;
  else if (msg.message.extendedTextMessage?.text) textContent = msg.message.extendedTextMessage.text;
  else if (msg.message.imageMessage?.caption) textContent = msg.message.imageMessage.caption;
  else if (msg.message.videoMessage?.caption) textContent = msg.message.videoMessage.caption;

  // If audio, skip (lead service doesn't handle audio yet)
  if (msg.message.audioMessage && !textContent) return;

  const upperText = textContent.trim().toUpperCase();
  const hasKeyword = upperText.includes(keyword) || upperText === keyword;

  console.log("[LEAD SERVICE] Phone:", phoneNumber, "| Text:", textContent.substring(0, 60), "| HasKeyword:", hasKeyword, "| State:", state ? JSON.stringify(state) : "none");

  // ---- If already completed, DO NOT respond at all ----
  if (state && state.completed) {
    console.log("[LEAD SERVICE] Lead already completed. Staying silent.");
    return;
  }

  // ---- If no state yet AND message contains keyword → START sequence ----
  if (!state && hasKeyword) {
    leadServiceStates[phoneNumber] = { step: 0, completed: false, name: null, startedAt: Date.now() };
    saveLeadStates();
    console.log("[LEAD SERVICE] New lead started for:", phoneNumber);
    await sendLeadStep(phoneNumber, userJid, 0);
    return;
  }

  // ---- If no state and no keyword → ignore (this person is not a lead) ----
  if (!state) {
    return;
  }

  // ---- Lead is in progress → extract name from message if not yet known ----
  if (!state.name) {
    const namePatterns = [
      /meu nome [\u00e9e] ([A-Z][a-z]+)/i,
      /me chamo ([A-Z][a-z]+)/i,
      /sou ([A-Z][a-z]+)/i,
      /aqui [\u00e9e] ([A-Z][a-z]+)/i,
      /([A-Z][a-z]{2,})/,
    ];
    for (const p of namePatterns) {
      const match = textContent.match(p);
      if (match && match[1].length > 2) {
        state.name = match[1];
        leadServiceStates[phoneNumber] = state;
        saveLeadStates();
        break;
      }
    }
  }

  // ---- Determine current step ----
  const currentStepIndex = state.step;
  const activeSteps = leadServiceConfig.steps.filter(s => s.message && s.message.trim());

  // If no active steps, go straight to final message
  if (activeSteps.length === 0) {
    await sendLeadFinal(phoneNumber, userJid);
    return;
  }

  // ---- Send the second message of current step if it exists ----
  const currentStep = activeSteps[currentStepIndex];
  if (currentStep && currentStep.message2 && currentStep.message2.trim()) {
    const msg2Text = currentStep.message2.replace(/{nome}/gi, state.name || "amigo(a)");
    await delay(1500);
    await sendSingleResponse(userJid, msg2Text);
    // Move to next step
    state.step = currentStepIndex + 1;
    leadServiceStates[phoneNumber] = state;
    saveLeadStates();
  }

  // ---- If there are more steps, send the next step's first message ----
  const updatedState = leadServiceStates[phoneNumber];
  if (updatedState.step < activeSteps.length) {
    await sendLeadStep(phoneNumber, userJid, updatedState.step);
  } else {
    // ---- All steps done → send final message and mark completed ----
    await sendLeadFinal(phoneNumber, userJid);
  }
}

async function sendLeadStep(phoneNumber, userJid, stepIndex) {
  const activeSteps = leadServiceConfig.steps.filter(s => s.message && s.message.trim());
  if (stepIndex >= activeSteps.length) return;

  const step = activeSteps[stepIndex];
  const state = leadServiceStates[phoneNumber];
  const name = state?.name || "amigo(a)";
  const text = step.message.replace(/{nome}/gi, name);

  console.log("[LEAD SERVICE] Sending step", stepIndex + 1, "of", activeSteps.length, "to", phoneNumber);

  // Send first message of the step
  await sendSingleResponse(userJid, text);

  // If the step has media, handle it (media commands in text)
  if (step.mediaAttachments && step.mediaAttachments.length > 0) {
    for (const media of step.mediaAttachments) {
      // Build media command
      const cmdMap = { audio: "AUDIO", image: "IMG", video: "VID", document: "DOC" };
      const cmd = cmdMap[media.type] || "DOC";
      await delay(1000);
      await sendSingleResponse(userJid, "[" + cmd + ":" + media.name + "]");
    }
  }

  // Update state — advance step after first message sent
  // (message2 will be handled on next user response in handleLeadServiceMessage)
  leadServiceStates[phoneNumber].step = stepIndex;
  saveLeadStates();
}

async function sendLeadFinal(phoneNumber, userJid) {
  const state = leadServiceStates[phoneNumber];
  const name = state?.name || "amigo(a)";

  console.log("[LEAD SERVICE] Sending final message to:", phoneNumber);

  // Send final message
  if (leadServiceConfig.finalMessage && leadServiceConfig.finalMessage.trim()) {
    const finalText = leadServiceConfig.finalMessage.replace(/{nome}/gi, name);
    await sendSingleResponse(userJid, finalText);
  }

  // Send second final message if configured
  if (leadServiceConfig.finalMessage2 && leadServiceConfig.finalMessage2.trim()) {
    await delay(2000);
    const finalText2 = leadServiceConfig.finalMessage2.replace(/{nome}/gi, name);
    await sendSingleResponse(userJid, finalText2);
  }

  // Mark as completed — will never respond again
  leadServiceStates[phoneNumber] = { ...leadServiceStates[phoneNumber], completed: true };
  saveLeadStates();
  console.log("[LEAD SERVICE] Lead", phoneNumber, "marked as COMPLETED. Will stay silent.");
}

// ---- Find file by name (exact or partial match) ----
function findMediaFile(fileName) {
  if (!fileName) return null;
  // 1. Exact match
  const exactPath = path.join(mediaFolder, fileName);
  if (fs.existsSync(exactPath)) return exactPath;
  // 2. Try sanitized version (spaces/parentheses replaced with underscores)
  const sanitized = fileName.replace(/[^a-zA-Z0-9._-]/g, "_");
  const sanitizedPath = path.join(mediaFolder, sanitized);
  if (fs.existsSync(sanitizedPath)) return sanitizedPath;
  // 3. Search for files containing the filename (handles timestamp prefixes)
  try {
    const files = fs.readdirSync(mediaFolder);
    // Try matching: fileName appears at the end of a stored file
    for (const f of files) {
      if (f.endsWith(fileName)) return path.join(mediaFolder, f);
      if (f.endsWith(sanitized)) return path.join(mediaFolder, f);
      // Partial match: fileName is a significant substring
      if (fileName.length > 10 && f.includes(fileName.substring(0, 20))) return path.join(mediaFolder, f);
      if (sanitized.length > 10 && f.includes(sanitized.substring(0, 20))) return path.join(mediaFolder, f);
    }
  } catch { /* ignore */ }
  return null;
}

// ---- Send a single response (text or media) ----
async function sendSingleResponse(userJid, response) {
  if (!response || !response.trim()) return;

  const imgMatch = response.match(/\[(IMG|IMAGE):([^\]]+)\]/i);
  const vidMatch = response.match(/\[(VID|VIDEO):([^\]]+)\]/i);
  const audioMatch = response.match(/\[(AUDIO|\u00c1UDIO):([^\]]+)\]/i);
  const docMatch = response.match(/\[(DOC|DOCUMENTO|PDF):([^\]]+)\]/i);

  // ---- Send AUDIO ----
  if (audioMatch) {
    const fileName = audioMatch[2].trim();
    const audioPath = findMediaFile(fileName);
    if (audioPath) {
      const ext = path.extname(audioPath).toLowerCase();
      const mimeMap = {
        ".mp3": "audio/mpeg",
        ".mpeg": "audio/mpeg",
        ".ogg": "audio/ogg",
        ".oga": "audio/ogg",
        ".opus": "audio/opus",
        ".webm": "audio/webm",
        ".wav": "audio/wav",
        ".m4a": "audio/mp4",
        ".aac": "audio/aac",
      };
      const mimetype = mimeMap[ext] || "audio/mpeg";
      await sock.sendMessage(userJid, {
        audio: { url: audioPath },
        mimetype: mimetype,
        ptt: false,
      });
      console.log("[IA ENVIOU AUDIO]:", path.basename(audioPath), "|", mimetype);
      return;
    } else {
      console.log("[IA] Audio n\u00e3o encontrado:", fileName);
      console.log("[IA] Pasta de midia:", mediaFolder);
      console.log("[IA] Arquivos na pasta:", fs.existsSync(mediaFolder) ? fs.readdirSync(mediaFolder).join(", ") : "pasta nao existe");
      const cleanText = response.replace(audioMatch[0], "(\u00e1udio n\u00e3o dispon\u00edvel)").trim();
      if (cleanText) await sock.sendMessage(userJid, { text: cleanText });
      return;
    }
  }

  // ---- Send IMAGE ----
  if (imgMatch) {
    const fileName = imgMatch[2].trim();
    const imgPath = findMediaFile(fileName);
    if (imgPath) {
      let caption = response.replace(imgMatch[0], "").trim();
      if (!caption) caption = undefined;
      await sock.sendMessage(userJid, {
        image: { url: imgPath },
        caption: caption,
      });
      console.log("[IA ENVIOU IMAGEM]:", fileName);
      return;
    } else {
      console.log("[IA] Imagem n\u00e3o encontrada:", fileName);
      const cleanText = response.replace(imgMatch[0], "(imagem n\u00e3o dispon\u00edvel)").trim();
      if (cleanText) await sock.sendMessage(userJid, { text: cleanText });
      return;
    }
  }

  // ---- Send VIDEO ----
  if (vidMatch) {
    const fileName = vidMatch[2].trim();
    const vidPath = findMediaFile(fileName);
    if (vidPath) {
      let caption = response.replace(vidMatch[0], "").trim();
      if (!caption) caption = undefined;
      await sock.sendMessage(userJid, {
        video: { url: vidPath },
        caption: caption,
      });
      console.log("[IA ENVIOU VIDEO]:", fileName);
      return;
    } else {
      console.log("[IA] V\u00eddeo n\u00e3o encontrado:", fileName);
      const cleanText = response.replace(vidMatch[0], "(v\u00eddeo n\u00e3o dispon\u00edvel)").trim();
      if (cleanText) await sock.sendMessage(userJid, { text: cleanText });
      return;
    }
  }

  // ---- Send DOCUMENT ----
  if (docMatch) {
    const fileName = docMatch[2].trim();
    const docPath = findMediaFile(fileName);
    if (docPath) {
      await sock.sendMessage(userJid, {
        document: { url: docPath },
        mimetype: "application/pdf",
      });
      console.log("[IA ENVIOU DOCUMENTO]:", fileName);
      return;
    } else {
      console.log("[IA] Documento n\u00e3o encontrado:", fileName);
      const cleanText = response.replace(docMatch[0], "(documento n\u00e3o dispon\u00edvel)").trim();
      if (cleanText) await sock.sendMessage(userJid, { text: cleanText });
      return;
    }
  }

  // ---- Plain text ----
  await sock.sendMessage(userJid, { text: response });
  console.log("[IA RESPONDEU]:", response.substring(0, 80));
}

// ---- Message Queue ----

async function processQueue() {
  if (isProcessing || messageQueue.length === 0) return;
  isProcessing = true;

  while (messageQueue.length > 0) {
    const msg = messageQueue.shift();
    try {
      const jid = msg.phone + "@s.whatsapp.net";
      await sock.sendMessage(jid, { text: msg.text });
      await delay(30000 + Math.random() * 30000);
    } catch (err) {
      console.error("Erro ao enviar:", err.message);
    }
  }

  isProcessing = false;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---- API Endpoints ----

// Health check pro Railway monitorar
app.get("/", (req, res) => {
  res.json({
    ok: true,
    uptime: process.uptime(),
    whatsapp: connectionState,
    phone: connectedPhone,
    queue: messageQueue.length,
    aiEnabled: autoReplyConfig.enabled,
  });
});

app.get("/api/status", (req, res) => {
  res.json({
    status: connectionState,
    qrCode: currentQR,
    pairingCode: currentPairingCode,
    phoneNumber: connectedPhone,
    queueSize: messageQueue.length,
  });
});

app.post("/api/connect", async (req, res) => {
  if (connectionState === "connected") {
    return res.json({ status: "connected", phoneNumber: connectedPhone });
  }

  // Reseta flag de desconexao manual pra permitir reconexao
  manualDisconnect = false;
  connectionState = "connecting";
  currentQR = null;
  currentPairingCode = null;

  // Se ja tem socket mas foi desconectado manualmente, fecha o antigo antes
  if (sock) {
    try { if (sock.ws) sock.ws.close(); } catch {}
    sock = null;
  }

  startWhatsApp();

  let attempts = 0;
  while (attempts < 20) {
    await delay(1000);
    if (currentQR || currentPairingCode || connectionState === "connected") break;
    attempts++;
  }

  res.json({
    status: connectionState,
    qrCode: currentQR,
    pairingCode: currentPairingCode,
    phoneNumber: connectedPhone,
  });
});

app.post("/api/pair", async (req, res) => {
  const { phoneNumber } = req.body;
  if (!phoneNumber) {
    return res.status(400).json({ error: "Numero de telefone obrigatorio" });
  }

  // Se o socket nao existe, inicia e espera até 15s pra ele ficar pronto
  if (!sock) {
    connectionState = "connecting";
    currentQR = null;
    currentPairingCode = null;
    startWhatsApp();

    // Espera o socket inicializar (polling a cada 500ms, timeout 15s)
    let waited = 0;
    while (!sock && waited < 15000) {
      await delay(500);
      waited += 500;
    }
  }

  if (!sock) {
    return res.status(500).json({ error: "Falha ao criar conexao com WhatsApp. Tente novamente em alguns segundos." });
  }

  // Espera até 10s pelo socket ficar no estado "open"
  let waitOpen = 0;
  while (connectionState !== "connected" && connectionState !== "qr" && waitOpen < 10000) {
    await delay(500);
    waitOpen += 500;
  }

  try {
    const code = await sock.requestPairingCode(phoneNumber);
    currentPairingCode = code;
    currentQR = null;
    connectionState = "pairing";
    console.log("[PAIR] Codigo gerado para:", phoneNumber);
    res.json({ status: "pairing", pairingCode: code });
  } catch (err) {
    const errMsg = err.message || String(err);
    console.error("[PAIR ERRO]:", errMsg);

    // Mensagens mais amigáveis para erros comuns
    if (errMsg.includes("Connection Closed") || errMsg.includes("closed")) {
      // Tenta reconectar e gerar de novo uma única vez
      console.log("[PAIR] Conexão fechada, tentando reconectar...");
      sock = null;
      connectionState = "connecting";
      startWhatsApp();
      await delay(5000);

      if (!sock) {
        return res.status(500).json({ error: "Nao foi possivel conectar ao WhatsApp. O servidor pode estar com problemas de rede. Tente novamente." });
      }

      try {
        const retryCode = await sock.requestPairingCode(phoneNumber);
        currentPairingCode = retryCode;
        currentQR = null;
        connectionState = "pairing";
        console.log("[PAIR] Codigo gerado na segunda tentativa:", phoneNumber);
        return res.json({ status: "pairing", pairingCode: retryCode });
      } catch (retryErr) {
        return res.status(500).json({ error: "WhatsApp recusou a conexao. Verifique se o numero esta correto e tente novamente em 1 minuto." });
      }
    }

    if (errMsg.includes("rate") || errMsg.includes("too many")) {
      return res.status(429).json({ error: "Muitas tentativas. Aguarde 1 minuto antes de tentar de novo." });
    }

    res.status(500).json({ error: "Falha ao gerar código: " + errMsg });
  }
});

app.post("/api/disconnect", async (req, res) => {
  if (sock) {
    manualDisconnect = true;
    try {
      // Fecha o WebSocket sem invalidar credenciais (sem logout)
      if (sock.ws) sock.ws.close();
    } catch {}
    sock = null;
  }
  connectionState = "disconnected";
  currentQR = null;
  currentPairingCode = null;
  connectedPhone = null;
  messageQueue = [];
  console.log("[DISCONNECT] Desconectado - credenciais preservadas para reconexao");
  res.json({ status: "disconnected" });
});

app.post("/api/send", (req, res) => {
  const { phone, text } = req.body;
  if (!phone || !text) {
    return res.status(400).json({ error: "phone e text obrigatorios" });
  }
  if (connectionState !== "connected") {
    return res.status(400).json({ error: "WhatsApp nao conectado" });
  }
  messageQueue.push({ phone, text });
  processQueue();
  res.json({ success: true, queueSize: messageQueue.length });
});

// ---- Auto-Reply AI Endpoints ----

app.get("/api/auto-reply/status", (req, res) => {
  res.json({
    enabled: autoReplyConfig.enabled,
    systemPrompt: autoReplyConfig.systemPrompt,
    hasApiKey: !!autoReplyConfig.apiKey,
    leadServiceEnabled: leadServiceConfig.enabled,
  });
});

app.post("/api/auto-reply/config", (req, res) => {
  const { enabled, apiKey, systemPrompt, leadServiceConfig: lsConfig } = req.body;
  if (apiKey !== undefined) autoReplyConfig.apiKey = apiKey;
  if (systemPrompt !== undefined) autoReplyConfig.systemPrompt = systemPrompt;
  if (enabled !== undefined) autoReplyConfig.enabled = enabled;
  if (lsConfig) {
    leadServiceConfig = {
      enabled: !!lsConfig.enabled,
      triggerKeyword: lsConfig.triggerKeyword || "",
      steps: Array.isArray(lsConfig.steps) ? lsConfig.steps : [],
      finalMessage: lsConfig.finalMessage || "",
      finalMessage2: lsConfig.finalMessage2 || "",
    };
    console.log("\n[LEAD SERVICE CONFIG] Ativo:", leadServiceConfig.enabled, "| Palavra-chave:", leadServiceConfig.triggerKeyword);
  }
  console.log("\n[CONFIG AUTO-REPLY] Ativo:", autoReplyConfig.enabled, "| Tem chave:", !!autoReplyConfig.apiKey);
  res.json({ success: true, enabled: autoReplyConfig.enabled, hasApiKey: !!autoReplyConfig.apiKey, leadServiceEnabled: leadServiceConfig.enabled });
});

// ---- Lead Service State API ----
app.get("/api/lead-service/state", (req, res) => {
  const list = Object.entries(leadServiceStates).map(([phone, s]) => ({
    phone, step: s.step, completed: s.completed, name: s.name, startedAt: s.startedAt,
  }));
  res.json({ states: list, config: leadServiceConfig });
});

app.delete("/api/lead-service/state/:phone", (req, res) => {
  delete leadServiceStates[req.params.phone];
  saveLeadStates();
  res.json({ success: true });
});

// ---- Media Management Endpoints ----

app.get("/api/media/list", (req, res) => {
  try {
    const files = fs.readdirSync(mediaFolder).map((name) => {
      const filePath = path.join(mediaFolder, name);
      const stat = fs.statSync(filePath);
      const ext = path.extname(name).toLowerCase();
      let type = "file";
      if ([".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp"].includes(ext)) type = "image";
      else if ([".mp4", ".mov", ".avi", ".mkv", ".webm"].includes(ext)) type = "video";
      return {
        name,
        type,
        size: stat.size,
        sizeFormatted: formatSize(stat.size),
        modifiedAt: stat.mtime.toISOString(),
      };
    }).sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
    res.json({ files });
  } catch (err) {
    res.status(500).json({ error: "Erro ao listar arquivos: " + err.message });
  }
});

app.post("/api/media/upload", upload.single("file"), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: "Nenhum arquivo enviado" });
  }
  console.log("[MEDIA UPLOAD]:", req.file.originalname, "->", req.file.filename);
  res.json({
    success: true,
    file: {
      name: req.file.filename,
      originalName: req.file.originalname,
      size: req.file.size,
      sizeFormatted: formatSize(req.file.size),
    },
  });
});

app.delete("/api/media/:filename", (req, res) => {
  const fileName = req.params.filename;
  if (fileName.includes("..") || fileName.includes("/") || fileName.includes("\\")) {
    return res.status(400).json({ error: "Nome de arquivo inv\u00e1lido" });
  }
  const filePath = path.join(mediaFolder, fileName);
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: "Arquivo n\u00e3o encontrado" });
  }
  try {
    fs.unlinkSync(filePath);
    console.log("[MEDIA DELETE]:", fileName);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: "Erro ao deletar: " + err.message });
  }
});

function formatSize(bytes) {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1048576) return (bytes / 1024).toFixed(1) + " KB";
  return (bytes / 1048576).toFixed(1) + " MB";
}

// ---- Conversation History API ----

app.get("/api/conversations", (req, res) => {
  try {
    const list = Object.entries(conversations).map(([phone, msgs]) => {
      const lastMsg = msgs[msgs.length - 1];
      return {
        phone,
        name: extractName(msgs),
        messageCount: msgs.length,
        lastMessage: (lastMsg?.content || "").substring(0, 100),
        lastTime: lastMsg?.timestamp || Date.now(),
        firstContact: msgs[0]?.timestamp || Date.now(),
      };
    }).sort((a, b) => b.lastTime - a.lastTime);
    res.json({ conversations: list });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/conversations/:phone/messages", (req, res) => {
  try {
    const phone = req.params.phone;
    const msgs = conversations[phone] || [];
    const messages = msgs.map((m, i) => ({
      id: "msg-" + i + "-" + m.timestamp,
      from: m.role === "user" ? "them" : "me",
      type: "text",
      content: m.content,
      timestamp: m.timestamp,
    }));
    const name = extractName(msgs);
    res.json({ phone, name, messages, messageCount: messages.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete("/api/conversations/:phone", (req, res) => {
  try {
    const phone = req.params.phone;
    delete conversations[phone];
    // Also reset lead service state for this phone
    if (leadServiceStates[phone]) {
      delete leadServiceStates[phone];
      saveLeadStates();
    }
    saveConversations();
    console.log("[CONVERSA] Memoria resetada para:", phone);
    res.json({ success: true, message: "Conversa resetada. A IA tratar\u00e1 este contato como novo." });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---- Health check extra pra Railway ----
app.get("/health", (req, res) => {
  res.status(connectionState === "connected" ? 200 : 200).json({
    status: "ok",
    connection: connectionState,
  });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log("====================================");
  console.log("  Servidor WhatsApp rodando!");
  console.log("  Porta: " + PORT);
  console.log("  Dados: " + dataDir);
  console.log("  Auto-resposta IA: " + (autoReplyConfig.enabled ? "ATIVADA" : "desativada"));
  console.log("  Pasta m\u00eddias: " + mediaFolder);
  console.log("====================================");
});
