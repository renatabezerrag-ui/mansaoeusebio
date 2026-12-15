// Atendente da Casa Eusébio — responde SÓ conversas que chegaram pelo anúncio da mansão.
// Outras conversas (família, odonto, grupos) são ignoradas pelo programa, antes de chegar na IA.
'use strict';
const fs = require('fs');
const path = require('path');
const pino = require('pino');
const Anthropic = require('@anthropic-ai/sdk');
const {
  default: makeWASocket, useMultiFileAuthState, fetchLatestBaileysVersion,
  DisconnectReason, Browsers, jidNormalizedUser,
} = require('baileys');

const BASE = __dirname;
const DATA = path.join(BASE, 'dados');
fs.mkdirSync(DATA, { recursive: true });
const LEADS_FILE = path.join(DATA, 'leads.json');
const LOG_FILE = path.join(DATA, 'atendente.log');
const REGRAS = fs.readFileSync(path.join(BASE, 'regras.txt'), 'utf8');

const CFG = {
  modelo: process.env.MODELO || 'claude-sonnet-5-5',
  agendaUrl: process.env.AGENDA_URL || 'http://127.0.0.1:8787/api/datas',
  ultimaData: process.env.ULTIMA_DATA || '2027-03-31',
  esperaSeg: Number(process.env.ESPERA_SEG || 25),      // espera o cliente terminar de digitar
  pausaHoras: Number(process.env.PAUSA_HORAS || 12),    // quando a Renata responde à mão
  maxRespostasHora: 12,
  site: 'https://mansaoeusebio.com.br',
  fotos: ['piscina.jpg', 'drone1.jpg', 'frente.jpg', 'pergolado.jpg', 'churrasqueira.jpg', 'piscina4.jpg'],
};
const ANUNCIO_TITULO = /mans[aã]o no eus[eé]bio/i;
const FRASE_ANUNCIO = /aluguel da mans[aã]o eus[eé]bio|mans[aã]o no eus[eé]bio para eventos/i;

function log(...a) {
  const l = `[${new Date().toLocaleString('pt-BR', { timeZone: 'America/Fortaleza' })}] ${a.join(' ')}`;
  console.log(l);
  try { fs.appendFileSync(LOG_FILE, l + '\n'); } catch {}
}

// ---------- memória das conversas ----------
let leads = {};
try { leads = JSON.parse(fs.readFileSync(LEADS_FILE, 'utf8')); } catch {}
let estado = { pausadoGeral: false };
const salvar = () => fs.writeFileSync(LEADS_FILE, JSON.stringify(leads, null, 1));

// ---------- textos das mensagens ----------
function textoDe(msg) {
  const m = msg.message || {};
  const inner = m.ephemeralMessage?.message || m.viewOnceMessage?.message || m;
  return inner.conversation || inner.extendedTextMessage?.text || inner.imageMessage?.caption
    || inner.videoMessage?.caption || inner.buttonsResponseMessage?.selectedDisplayText || '';
}
function tipoDe(msg) {
  const m = msg.message || {};
  const inner = m.ephemeralMessage?.message || m;
  if (inner.audioMessage) return 'audio';
  if (inner.imageMessage) return 'imagem';
  if (inner.videoMessage) return 'video';
  if (inner.documentMessage) return 'documento';
  if (inner.stickerMessage) return 'figurinha';
  return 'texto';
}
function anuncioDe(msg) {
  const m = msg.message || {};
  const inner = m.ephemeralMessage?.message || m;
  const ctx = inner.extendedTextMessage?.contextInfo || inner.imageMessage?.contextInfo
    || inner.conversation?.contextInfo || inner.messageContextInfo || null;
  return ctx?.externalAdReply || null;
}

// Decide se uma conversa NOVA é da Casa Eusébio. Só entra aqui o que veio do anúncio da mansão.
function ehLeadDaCasa(msg) {
  const ad = anuncioDe(msg);
  if (ad && (ANUNCIO_TITULO.test(ad.title || '') || ANUNCIO_TITULO.test(ad.body || ''))) return 'anuncio';
  if (FRASE_ANUNCIO.test(textoDe(msg))) return 'frase-do-anuncio';
  return null;
}

// ---------- agenda ----------
async function agenda() {
  try {
    const r = await fetch(CFG.agendaUrl, { signal: AbortSignal.timeout(8000) });
    const j = await r.json();
    return new Set(j.reservadas || []);
  } catch (e) { log('ERRO agenda', e.message); return null; }
}
function hojeISO() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Fortaleza' });
}
function calendarioTexto(reservadas) {
  const dias = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'];
  const out = [];
  const [y, m, d] = hojeISO().split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const fim = CFG.ultimaData;
  while (true) {
    const iso = dt.toISOString().slice(0, 10);
    if (iso > fim) break;
    out.push(`${iso.split('-').reverse().join('/')} ${dias[dt.getUTCDay()]} ${reservadas.has(iso) ? 'OCUPADO' : 'livre'}`);
    dt.setUTCDate(dt.getUTCDate() + 1);
  }
  return out.join('\n');
}

// ---------- IA ----------
let _ia; const iaCli = () => _ia || (_ia = new (Anthropic.default || Anthropic)());
async function pensar(lead, reservadas) {
  const hoje = hojeISO();
  const sistema = `${REGRAS}

HOJE: ${hoje.split('-').reverse().join('/')}.
AGENDA ATUALIZADA (de hoje até ${CFG.ultimaData.split('-').reverse().join('/')}; depois disso não aceitamos reserva):
${reservadas ? calendarioTexto(reservadas) : 'AGENDA INDISPONÍVEL AGORA: não confirme nenhuma data, diga que vai verificar e avise a Renata.'}

COMO RESPONDER (formato obrigatório):
Responda SOMENTE com um JSON, sem nada antes ou depois:
{"sobre_a_casa": true/false, "mensagens": ["texto 1", "texto 2"], "enviar_fotos": true/false, "avisar_renata": "texto ou null", "visita": {"dia": "DD/MM", "hora": "HH:MM", "nome": "..."} ou null}
- "mensagens": 1 a 3 mensagens curtas de WhatsApp. Lista vazia [] se não houver nada a dizer agora (ex.: o cliente só agradeceu ou mandou "ok").
- "sobre_a_casa": false se a conversa NÃO for sobre a mansão; nesse caso "mensagens" deve ser [].
- "enviar_fotos": true só se o cliente pediu fotos. As fotos são enviadas automaticamente; nas mensagens, diga só algo como "Vou te mandar umas fotos" e mande também o site.
- "avisar_renata": preencha quando a regra mandar passar para a Renata, quando marcar visita, ou quando o cliente quiser fechar. Escreva curto, com o que ela precisa saber.
- "visita": preencha só quando dia e horário estiverem combinados com o cliente.`;
  const hist = lead.historico.slice(-40).map(h => `${h.de === 'cliente' ? 'CLIENTE' : 'RENATA'} (${h.quando}): ${h.texto}`).join('\n');
  const user = `Conversa completa com o cliente ${lead.nome || ''} (${lead.numero || lead.jid}):\n\n${hist}\n\nEscreva a próxima resposta da Renata seguindo as regras. Lembre: leia tudo, responda só o que foi perguntado.`;
  const r = await iaCli().messages.create({
    model: CFG.modelo, max_tokens: 900, system: sistema,
    messages: [{ role: 'user', content: user }],
  });
  const txt = r.content.map(c => c.text || '').join('').trim();
  return analisar(txt);
}
function analisar(txt) {
  const a = txt.indexOf('{'), b = txt.lastIndexOf('}');
  if (a < 0 || b < 0) throw new Error('resposta da IA sem JSON: ' + txt.slice(0, 200));
  const j = JSON.parse(txt.slice(a, b + 1));
  return {
    sobre: j.sobre_a_casa !== false,
    mensagens: Array.isArray(j.mensagens) ? j.mensagens.filter(s => typeof s === 'string' && s.trim()).slice(0, 3) : [],
    fotos: j.enviar_fotos === true,
    avisar: typeof j.avisar_renata === 'string' && j.avisar_renata.trim() && j.avisar_renata !== 'null' ? j.avisar_renata.trim() : null,
    visita: j.visita && typeof j.visita === 'object' ? j.visita : null,
  };
}

// ---------- WhatsApp ----------
let sock, eu, labelCasa = null;
const enviadosPeloBot = new Set();
const timers = {};

async function enviar(jid, conteudo) {
  const r = await sock.sendMessage(jid, conteudo);
  if (r?.key?.id) enviadosPeloBot.add(r.key.id);
  return r;
}
async function avisarRenata(texto) {
  if (!eu) return;
  try { await enviar(eu, { text: `🏠 *Atendente Casa Eusébio*\n${texto}` }); } catch (e) { log('ERRO aviso', e.message); }
}
const dormir = ms => new Promise(r => setTimeout(r, ms));
const agoraTxt = () => new Date().toLocaleString('pt-BR', { timeZone: 'America/Fortaleza', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

async function responder(jid) {
  const lead = leads[jid];
  if (!lead || estado.pausadoGeral) return;
  if (lead.pausadoAte && Date.now() < lead.pausadoAte) return;
  const ultimaHora = (lead.respostas || []).filter(t => Date.now() - t < 3600e3);
  if (ultimaHora.length >= CFG.maxRespostasHora) { log('limite por hora', jid); return; }
  const ult = lead.historico[lead.historico.length - 1];
  if (!ult || ult.de !== 'cliente') return;

  const reservadas = await agenda();
  let dec;
  try { dec = await pensar(lead, reservadas); }
  catch (e) { log('ERRO IA', e.message); await avisarRenata(`Não consegui responder ${lead.nome || lead.numero || jid}. Responda você, por favor.`); return; }

  if (!dec.sobre) {
    lead.ignorar = true; salvar();
    log('não é sobre a casa, deixei de atender', jid);
    await avisarRenata(`A conversa com ${lead.nome || lead.numero || jid} não parece ser sobre a casa. Parei de responder ela.`);
    return;
  }
  for (const t of dec.mensagens) {
    await sock.presenceSubscribe(jid).catch(() => {});
    await sock.sendPresenceUpdate('composing', jid).catch(() => {});
    await dormir(Math.min(8000, 1500 + t.length * 35));
    await enviar(jid, { text: t });
    lead.historico.push({ de: 'renata', texto: t, quando: agoraTxt() });
  }
  if (dec.fotos) {
    for (const f of CFG.fotos.slice(0, 4)) {
      try { await enviar(jid, { image: { url: `${CFG.site}/${f}` } }); await dormir(1500); } catch (e) { log('ERRO foto', f, e.message); }
    }
    lead.historico.push({ de: 'renata', texto: '[enviou 4 fotos da casa]', quando: agoraTxt() });
  }
  await sock.sendPresenceUpdate('paused', jid).catch(() => {});
  lead.respostas = [...ultimaHora, Date.now()];
  salvar();
  if (dec.visita) lead.visita = dec.visita;
  if (dec.avisar || dec.visita) {
    const v = dec.visita ? `\n📅 *Visita marcada:* ${dec.visita.dia} às ${dec.visita.hora}${dec.visita.nome ? ' — ' + dec.visita.nome : ''}` : '';
    await avisarRenata(`Cliente: ${lead.nome || ''} ${lead.numero ? '(' + lead.numero + ')' : ''}\n${dec.avisar || ''}${v}`);
  }
  log('respondi', jid, dec.mensagens.length, 'mensagens');
}

function agendar(jid) {
  clearTimeout(timers[jid]);
  timers[jid] = setTimeout(() => responder(jid).catch(e => log('ERRO responder', e.message)), CFG.esperaSeg * 1000);
}

async function comando(texto) {
  const t = texto.trim().toLowerCase();
  if (t === '#pausar') { estado.pausadoGeral = true; await avisarRenata('⏸️ Atendimento automático PAUSADO. Mande #ligar para voltar.'); }
  else if (t === '#ligar') { estado.pausadoGeral = false; await avisarRenata('▶️ Atendimento automático LIGADO.'); }
  else if (t === '#status') {
    const ativos = Object.values(leads).filter(l => !l.ignorar).length;
    await avisarRenata(`${estado.pausadoGeral ? '⏸️ PAUSADO' : '▶️ LIGADO'}\nConversas da casa: ${ativos}`);
  } else if (t.startsWith('#incluir ')) {
    const n = t.replace('#incluir', '').replace(/\D/g, '');
    if (n.length >= 10) {
      const jid = `${n.startsWith('55') ? n : '55' + n}@s.whatsapp.net`;
      leads[jid] = leads[jid] || { jid, numero: n, historico: [], desde: Date.now() };
      leads[jid].ignorar = false; salvar();
      await avisarRenata(`Ok, vou atender o número ${n} quando ele mandar a próxima mensagem.`);
    }
  } else if (t.startsWith('#retomar ')) {
    const n = t.replace(/\D/g, '');
    const l = Object.values(leads).find(x => (x.numero || x.jid).includes(n));
    if (l) { l.pausadoAte = 0; salvar(); await avisarRenata(`Voltei a atender ${l.nome || l.numero}.`); }
  } else if (t === '#ajuda') {
    await avisarRenata('#pausar — para tudo\n#ligar — volta a atender\n#status — situação\n#incluir 85999999999 — atender um número\n#retomar 85999999999 — voltar a atender quem você assumiu');
  }
}

process.on('unhandledRejection', (e) => log('aviso:', e?.message || e));
process.on('uncaughtException', (e) => log('erro:', e?.message || e));

async function iniciar(modoParear, numeroParear) {
  const { state, saveCreds } = await useMultiFileAuthState(path.join(DATA, 'sessao'));
  const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }));
  sock = makeWASocket({
    version, auth: state, logger: pino({ level: 'silent' }),
    browser: Browsers.windows('Chrome'), markOnlineOnConnect: false, syncFullHistory: false,
    connectTimeoutMs: 60000, defaultQueryTimeoutMs: undefined, keepAliveIntervalMs: 20000,
  });
  sock.ev.on('creds.update', saveCreds);
  let pediuCodigo = false;
  sock.ev.on('connection.update', async (u) => {
    if (modoParear && u.connection) log('conexao:', u.connection);
    if (modoParear && u.qr && numeroParear === 'qr') {
      console.clear();
      console.log('\nNo WhatsApp Business: Dispositivos conectados > Conectar dispositivo > aponte a camera para este QR:\n');
      require('qrcode-terminal').generate(u.qr, { small: true });
      console.log('\n(o QR muda sozinho a cada 20 segundos, e normal)\n');
    } else if (modoParear && u.qr && !pediuCodigo && !sock.authState.creds.registered) {
      pediuCodigo = true;
      const code = await sock.requestPairingCode(numeroParear);
      console.log('\n==========================================');
      console.log(`  CÓDIGO PARA O CELULAR:  ${code.slice(0, 4)}-${code.slice(4)}`);
      console.log('==========================================');
      console.log('No WhatsApp Business: Dispositivos conectados > Conectar dispositivo >');
      console.log('"Conectar com número de telefone" e digite o código acima.\n');
    }
    if (u.connection === 'open') {
      eu = jidNormalizedUser(sock.user.id);
      log('CONECTADO como', eu);
      if (modoParear) { console.log('\n✅ CONECTADO! Pode fechar com Ctrl+C se não fechar sozinho.'); await dormir(4000); process.exit(0); }
      await avisarRenata('▶️ Atendente da Casa Eusébio LIGADO. Mande #ajuda para ver os comandos.');
    }
    if (u.connection === 'close') {
      const code = u.lastDisconnect?.error?.output?.statusCode;
      log('conexão caiu', code);
      if (code === DisconnectReason.loggedOut) { log('DESCONECTADO pelo celular. Precisa parear de novo.'); process.exit(1); }
      if (modoParear && code === DisconnectReason.restartRequired) { console.log('Código aceito, finalizando a conexão...'); return iniciar(modoParear, numeroParear); }
      setTimeout(() => iniciar(modoParear, numeroParear), modoParear ? 1000 : 5000);
    }
  });
  sock.ev.on('labels.edit', (l) => { if (!l.deleted && /casa eus[eé]bio/i.test(l.name || '')) { labelCasa = l.id; log('etiqueta Casa Eusébio', l.id); } });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;
    for (const msg of messages) {
      try {
        const jid = msg.key.remoteJid;
        if (!jid || jid.endsWith('@g.us') || jid === 'status@broadcast' || jid.endsWith('@newsletter') || jid.endsWith('@broadcast')) continue;
        const texto = textoDe(msg);
        // Comandos da Renata: ela manda mensagem para ela mesma
        if (msg.key.fromMe && eu && jidNormalizedUser(jid) === eu) { if (texto.startsWith('#')) await comando(texto); continue; }
        if (msg.key.fromMe) {
          // Renata respondeu à mão numa conversa da casa: o robô para de responder ali
          if (leads[jid] && !enviadosPeloBot.has(msg.key.id)) {
            leads[jid].historico.push({ de: 'renata', texto: texto || `[${tipoDe(msg)}]`, quando: agoraTxt() });
            leads[jid].pausadoAte = Date.now() + CFG.pausaHoras * 3600e3; salvar();
            clearTimeout(timers[jid]);
            log('Renata assumiu', jid);
          }
          continue;
        }
        // Mensagem de cliente
        let lead = leads[jid];
        if (!lead) {
          const origem = ehLeadDaCasa(msg);
          if (!origem) continue; // NÃO é da casa: ignora sem olhar
          lead = leads[jid] = { jid, numero: jid.endsWith('@s.whatsapp.net') ? jid.split('@')[0] : '', nome: msg.pushName || '', historico: [], desde: Date.now(), origem };
          log('novo cliente da casa', jid, origem);
          if (labelCasa) sock.addChatLabel(jid, labelCasa).catch(e => log('etiqueta falhou', e.message));
        }
        if (lead.ignorar) continue;
        if (msg.pushName && !lead.nome) lead.nome = msg.pushName;
        const tipo = tipoDe(msg);
        const ad = anuncioDe(msg);
        lead.historico.push({ de: 'cliente', texto: (ad ? `[veio do anúncio "${ad.title || ''}"] ` : '') + (texto || `[mandou ${tipo}]`), quando: agoraTxt() });
        salvar();
        if (tipo === 'audio' && !texto) await avisarRenata(`${lead.nome || lead.numero} mandou um ÁUDIO. Eu não consigo ouvir, escute você, por favor.`);
        agendar(jid);
      } catch (e) { log('ERRO mensagem', e.message); }
    }
  });
}

module.exports = { ehLeadDaCasa, analisar, calendarioTexto, textoDe, tipoDe, iniciar };

if (require.main === module) {
  const i = process.argv.indexOf('--parear');
  if (i > 0) { const a = process.argv[i + 1] || 'qr'; iniciar(true, a === 'qr' ? 'qr' : a.replace(/\D/g, '')); }
  else {
    if (!process.env.ANTHROPIC_API_KEY) { console.error('Falta a chave ANTHROPIC_API_KEY no arquivo .env'); process.exit(1); }
    iniciar(false);
  }
}
