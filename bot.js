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
  pausaHoras: Number(process.env.PAUSA_HORAS || 3),    // quando a Renata responde à mão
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
for (const l of Object.values(leads)) if (l.origem === 'historico' && !l.ignorar) l.ignorar = true;
for (const l of Object.values(leads)) if (!l.ultimaAtividade) l.ultimaAtividade = (l.respostas || []).slice(-1)[0] || l.desde || Date.now();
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
  // procura o "veio do anúncio" em qualquer parte da mensagem
  const achar = (o, d) => {
    if (!o || typeof o !== 'object' || d > 6) return null;
    if (o.externalAdReply) return o.externalAdReply;
    for (const k of Object.keys(o)) { const r = achar(o[k], d + 1); if (r) return r; }
    return null;
  };
  return achar(msg.message, 0);
}

// Decide se uma conversa NOVA é da Casa Eusébio. Só entra aqui o que veio do anúncio da mansão.
function ehLeadDaCasa(msg) {
  const ad = anuncioDe(msg);
  if (ad && [ad.title, ad.body, ad.sourceUrl, ad.ctwaClid ? '' : ''].some(x => ANUNCIO_TITULO.test(x || '') || /mans[aã]o|eus[eé]bio|espaco\.?eusebio/i.test(x || ''))) return 'anuncio';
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
{"sobre_a_casa": true/false, "mensagens": ["texto 1", "texto 2"], "enviar_fotos": true/false, "avisar_renata": "texto ou null", "chamar_renata": true/false, "visita": {"dia": "DD/MM", "hora": "HH:MM", "nome": "..."} ou null}
- "mensagens": 1 a 3 mensagens curtas de WhatsApp. Lista vazia [] se não houver nada a dizer agora (ex.: o cliente só agradeceu ou mandou "ok").
- "sobre_a_casa": false se a conversa NÃO for sobre a mansão; nesse caso "mensagens" deve ser [].
- "enviar_fotos": true só se o cliente pediu fotos. As fotos são enviadas automaticamente; nas mensagens, diga só algo como "Vou te mandar umas fotos" e mande também o site.
- "chamar_renata": true quando a regra QUANDO CHAMAR A RENATA mandar (visita, fechar, desconto, pergunta que não está nas regras, reclamação). A Renata assume o cliente.
- "avisar_renata": sempre que "chamar_renata" for true, escreva aqui um resumo curto pra Renata: o que o cliente quer (datas, tipo de evento, nº de pessoas) e o que ele perguntou ou pediu. Também use para outros avisos importantes.
- "visita": preencha só quando dia e horário estiverem combinados com o cliente.`;
  const hist = lead.historico.slice(-40).map(h => `${h.de === 'cliente' ? 'CLIENTE' : 'RENATA'} (${h.quando}): ${h.texto}`).join('\n');
  const retorno = lead.retorno ? `\n\nRETORNO (follow-up nº ${lead.retorno}): o cliente parou de responder desde ${lead.historico[lead.historico.length - 1].quando}. Siga a seção RETORNO NO DIA SEGUINTE das regras.` : '';
  const atraso = lead.retomada ? `\n\nATENÇÃO: a última mensagem do cliente ficou SEM RESPOSTA desde ${lead.historico[lead.historico.length - 1].quando}. Comece pedindo desculpa pela demora, de forma curta e natural (ex.: "Oi, desculpa a demora!"), e responda o que ele perguntou. Se a data que ele pediu já passou, não ofereça essa data: pergunte se ainda tem interesse em outra. Se a conversa já estava encerrada ou o cliente disse que não queria mais, devolva "mensagens": [].` : '';
  const user = `Conversa completa com o cliente ${lead.nome || ''} (${lead.numero || lead.jid}):\n\n${hist}${atraso}${retorno}\n\nEscreva a próxima resposta da Renata seguindo as regras. Lembre: leia tudo, responda só o que foi perguntado.`;
  const r = await iaCli().messages.create({
    model: CFG.modelo, max_tokens: 1600, system: sistema,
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
    chamar: j.chamar_renata === true,
  };
}

// ---------- WhatsApp ----------
const LABEL_FILE = path.join(DATA, 'etiqueta.txt');
let sock, eu, labelCasa = null, tentativas = 0;
try { labelCasa = fs.readFileSync(LABEL_FILE, 'utf8').trim() || null; } catch {}
const enviadosPeloBot = new Set();
const timers = {};

async function enviar(jid, conteudo) {
  const r = await sock.sendMessage(jid, conteudo);
  if (r?.key?.id) enviadosPeloBot.add(r.key.id);
  return r;
}
async function avisarRenata(texto) {
  if (!eu) return;
  const t = { text: `🏠 *Atendente Casa Eusébio*\n${texto}` };
  try { await enviar(eu, t); }
  catch (e) {
    const lid = sock.user?.lid ? jidNormalizedUser(sock.user.lid) : null;
    log('ERRO aviso', e.message, 'tentando', lid || '-');
    if (lid) { try { await enviar(lid, t); } catch (e2) { log('ERRO aviso lid', e2.message); } }
  }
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
  if (!ult || (ult.de !== 'cliente' && !lead.retorno)) return;

  const reservadas = await agenda();
  let dec;
  try { dec = await pensar(lead, reservadas).catch(e => { log('IA falhou, tentando de novo', e.message.slice(0, 80)); return pensar(lead, reservadas); }); }
  catch (e) { log('ERRO IA', e.message); await avisarRenata(`Não consegui responder ${lead.nome || lead.numero || jid}. Responda você, por favor.`); return; }

  if (!dec.sobre) {
    lead.ignorar = true; salvar();
    log('não é sobre a casa, deixei de atender', jid);
    if (lead.origem === 'palavras') return;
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
  const primeiraVez = !lead.historico.some(h => h.de === 'renata');
  if (primeiraVez && dec.mensagens.length) dec.fotos = true;
  if (dec.fotos) {
    for (const f of CFG.fotos.slice(0, 4)) {
      try { await enviar(jid, { image: { url: `${CFG.site}/${f}` } }); await dormir(1500); } catch (e) { log('ERRO foto', f, e.message); }
    }
    lead.historico.push({ de: 'renata', texto: '[enviou 4 fotos da casa]', quando: agoraTxt() });
  }
  await sock.sendPresenceUpdate('paused', jid).catch(() => {});
  lead.respostas = [...ultimaHora, Date.now()];
  lead.retomada = false;
  lead.ultimaAtividade = Date.now();
  salvar();
  if (dec.visita) lead.visita = dec.visita;
  if (dec.chamar) {
    lead.chamouRenata = Date.now();
    lead.pausadoAte = Date.now() + 48 * 3600e3; // a Renata assume; o robô fica quieto 48h nessa conversa
    salvar();
    const link = lead.numero ? `\nAbrir conversa: https://wa.me/${lead.numero}` : '';
    const v = dec.visita ? `\n📅 Visita pedida: ${dec.visita.dia || '?'} ${dec.visita.hora || ''}` : '';
    await avisarRenata(`🚨 *ATENDA ESTE CLIENTE*\n${lead.nome || 'Cliente'} ${lead.numero ? '(' + lead.numero + ')' : ''}\n${dec.avisar || 'Precisa falar com você.'}${v}${link}\n\n(Parei de responder ele. Mande #retomar ${lead.numero || ''} se quiser que eu volte.)`);
    log('chamei a Renata', jid);
  } else if (dec.avisar || dec.visita) {
    const v = dec.visita ? `\n📅 *Visita:* ${dec.visita.dia} às ${dec.visita.hora}${dec.visita.nome ? ' — ' + dec.visita.nome : ''}` : '';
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
    if (l) { l.pausadoAte = 0; l.chamouRenata = 0; salvar(); await avisarRenata(`Voltei a atender ${l.nome || l.numero}.`); }
  } else if (t === '#relatorio' || t === '#relatório') {
    await avisarRenata(montarRelatorio(rel.ultimo));
  } else if (t === '#revisar') {
    montarLeadsDoHistorico(); revisarPendentes().catch(e => log('ERRO revisão', e.message));
  } else if (t === '#ajuda') {
    await avisarRenata('#pausar — para tudo\n#ligar — volta a atender\n#status — situação\n#incluir 85999999999 — atender um número\n#retomar 85999999999 — voltar a atender quem você assumiu\n#revisar — revisar e responder as conversas pendentes do anúncio\n#relatorio — relatório agora');
  }
}

const PALAVRAS_CASA = /mans[aã]o|eus[eé]bio|hospedagem|di[aá]ria|r[eé]veillon|carnaval|piscina|su[ií]tes|casa eus|espa[cç]o eus|aluguel da casa|alugar a casa/i;
const PALAVRAS_AMPLAS = /alug|mans[aã]o|eus[eé]bio|evento|festa|anivers[aá]rio|casamento|confraterniz|hospedagem|temporada|di[aá]ria|r[eé]veillon|carnaval|piscina|espa[cç]o para|disponibilidade|valor da casa|visitar a casa|conhecer a casa/i;
const chatsEtiquetados = new Set();
try { for (const j of JSON.parse(fs.readFileSync(path.join(DATA, 'etiquetados.json'), 'utf8'))) chatsEtiquetados.add(j); } catch {}
function historicoDoNumero(pn) {
  let bruto; try { bruto = JSON.parse(fs.readFileSync(HIST_FILE, 'utf8')); } catch { return []; }
  const lista = bruto[pn] || [];
  const vistos = new Set();
  const quando = ts => new Date(ts * 1000).toLocaleString('pt-BR', { timeZone: 'America/Fortaleza', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  return lista.filter(m => { const k = m.ts + m.texto + m.fromMe; if (vistos.has(k)) return false; vistos.add(k); return true; })
    .sort((a, b) => a.ts - b.ts).map(m => ({ de: m.fromMe ? 'renata' : 'cliente', texto: m.texto, quando: quando(m.ts) }));
}

// ---------- etiqueta "Casa Eusébio" ----------
async function garantirEtiqueta() {
  if (labelCasa) return labelCasa;
  try {
    const id = '9177';
    await sock.addLabel(eu, { id, name: 'Casa Eusébio', color: 2, deleted: false });
    labelCasa = id; try { fs.writeFileSync(LABEL_FILE, id); } catch {} log('etiqueta Casa Eusébio criada', id);
  } catch (e) { log('não consegui criar etiqueta', e.message); }
  return labelCasa;
}
async function etiquetar(jid) {
  const lead = leads[jid];
  if (!lead || lead.etiquetado) return;
  const id = await garantirEtiqueta();
  if (!id) return;
  try { await sock.addChatLabel(jid, id); lead.etiquetado = true; salvar(); } catch (e) { log('etiqueta falhou', jid, e.message); }
}

// ---------- revisar conversas antigas (histórico que o celular manda ao conectar) ----------
const historicoBruto = {}; // jid -> [{fromMe, texto, ts, ad}]
try { Object.assign(historicoBruto, JSON.parse(fs.readFileSync(path.join(DATA, 'historico-bruto.json'), 'utf8'))); } catch {}
let ultimoHistorico = 0;
const HIST_FILE = path.join(DATA, 'historico-bruto.json');
function guardarHistorico(messages) {
  for (const msg of messages || []) {
    const jid = msg.key?.remoteJid;
    if (!jid || !jid.endsWith('@s.whatsapp.net')) continue;
    const ts = Number(msg.messageTimestamp?.low ?? msg.messageTimestamp ?? 0);
    if (!ts || Date.now() / 1000 - ts > 30 * 86400) continue; // só últimos 30 dias
    const texto = textoDe(msg);
    const ad = anuncioDe(msg);
    const lead = ehLeadDaCasa(msg);
    (historicoBruto[jid] = historicoBruto[jid] || []).push({ fromMe: !!msg.key.fromMe, texto: texto || `[${tipoDe(msg)}]`, ts, ad: ad?.title || '', lead: !!lead, nome: msg.pushName || '' });
  }
  ultimoHistorico = Date.now();
  try { fs.writeFileSync(HIST_FILE, JSON.stringify(historicoBruto)); } catch {}
}
function montarLeadsDoHistorico() {
  let bruto = historicoBruto;
  if (!Object.keys(bruto).length) { try { bruto = JSON.parse(fs.readFileSync(HIST_FILE, 'utf8')); } catch { return 0; } }
  let n = 0;
  for (const [jid, lista] of Object.entries(bruto)) {
    if (!lista.some(m => m.lead)) continue; // só conversas que vieram do anúncio da casa
    const vistos = new Set();
    const ord = lista.filter(m => { const k = m.ts + m.texto + m.fromMe; if (vistos.has(k)) return false; vistos.add(k); return true; }).sort((a, b) => a.ts - b.ts);
    const quando = ts => new Date(ts * 1000).toLocaleString('pt-BR', { timeZone: 'America/Fortaleza', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
    const nome = (ord.find(m => !m.fromMe && m.nome) || {}).nome || '';
    const historico = ord.map(m => ({ de: m.fromMe ? 'renata' : 'cliente', texto: (m.ad && !m.fromMe ? `[veio do anúncio "${m.ad}"] ` : '') + m.texto, quando: quando(m.ts) }));
    const antigo = leads[jid];
    if (antigo && antigo.historico.length >= historico.length) continue;
    leads[jid] = { ...(antigo || {}), jid, numero: jid.split('@')[0], nome: antigo?.nome || nome, historico, desde: antigo?.desde || ord[0].ts * 1000, origem: 'historico' };
    n++;
  }
  salvar();
  return n;
}
async function revisarPendentes() {
  const pend = Object.values(leads).filter(l => !l.ignorar && l.historico.length && l.historico[l.historico.length - 1].de === 'cliente' && !l.revisado);
  await avisarRenata(`🔎 Revisei as conversas do anúncio: ${Object.keys(leads).length} da casa, ${pend.length} sem resposta. Vou responder as pendentes com calma, uma de cada vez.`);
  const feitos = [];
  for (const l of pend) {
    if (estado.pausadoGeral) break;
    l.retomada = true; l.revisado = true; salvar();
    const antes = l.historico.length;
    await responder(l.jid).catch(e => log('ERRO revisar', e.message));
    if (l.historico.length > antes) feitos.push(l.nome || l.numero);
    await dormir(60000 + Math.random() * 60000); // 1 a 2 minutos entre clientes
  }
  for (const l of Object.values(leads)) await etiquetar(l.jid);
  await avisarRenata(`✅ Revisão terminada. Respondi: ${feitos.length ? feitos.join(', ') : 'ninguém (nada pendente)'}.`);
}

// ---------- retorno no dia seguinte ----------
let seguindo = false;
async function seguirClientes() {
  if (seguindo || estado.pausadoGeral || !sock?.user) return;
  const h = Number(new Date().toLocaleString('en-US', { timeZone: 'America/Fortaleza', hour: 'numeric', hour12: false }));
  if (h < 9 || h >= 19) return; // só em horário comercial
  seguindo = true;
  try {
    const agora = Date.now();
    const lista = Object.values(leads).filter(l => !l.ignorar && l.historico.length && l.ultimaAtividade
      && (l.followups || 0) < 2 && !l.visita && !l.chamouRenata && !(l.pausadoAte && agora < l.pausadoAte)
      && l.historico[l.historico.length - 1].de === 'renata'
      && agora - l.ultimaAtividade > ((l.followups || 0) === 0 ? 20 : 44) * 3600e3);
    for (const l of lista) {
      if (estado.pausadoGeral) break;
      l.retorno = (l.followups || 0) + 1; salvar();
      const antes = l.historico.length;
      await responder(l.jid).catch(e => log('ERRO retorno', e.message));
      l.followups = (l.followups || 0) + 1; l.retorno = 0;
      if (l.historico.length === antes) { l.followups = 2; } // IA achou melhor não mandar
      l.ultimaAtividade = Date.now(); salvar();
      if (l.historico.length > antes) { log('retorno enviado', l.jid, 'nº', l.followups); await avisarRenata(`🔁 Mandei retorno nº ${l.followups} para ${l.nome || l.numero}.`); }
      await dormir(120000 + Math.random() * 120000);
    }
  } finally { seguindo = false; }
}
setInterval(() => seguirClientes().catch(e => log('ERRO retornos', e.message)), 30 * 60e3);
// cliente que ficou sem resposta (erro, queda, etc.): tenta de novo a cada 10 min
setInterval(() => {
  if (estado.pausadoGeral || !sock?.user) return;
  const agora = Date.now();
  for (const l of Object.values(leads)) {
    if (l.ignorar || l.chamouRenata || (l.pausadoAte && agora < l.pausadoAte) || timers[l.jid]?._idleTimeout > 0 && !timers[l.jid]._destroyed) continue;
    const u = l.historico[l.historico.length - 1];
    if (u && u.de === 'cliente' && agora - (l.ultimaAtividade || 0) > 10 * 60e3 && agora - (l.ultimaAtividade || 0) < 3 * 86400e3 && (l.tentativasPend || 0) < 3) {
      l.tentativasPend = (l.tentativasPend || 0) + 1; salvar();
      log('cliente sem resposta, tentando de novo', l.jid);
      agendar(l.jid);
    }
  }
}, 10 * 60e3);

// ---------- relatório 12h e 20h ----------
const REL_FILE = path.join(DATA, 'relatorio.json');
let rel = { ultimo: Date.now() - 12 * 3600e3, enviados: {} };
try { rel = { ...rel, ...JSON.parse(fs.readFileSync(REL_FILE, 'utf8')) }; } catch {}
function montarRelatorio(desde) {
  const L = Object.values(leads);
  const ativos = L.filter(l => (l.ultimaAtividade || 0) >= desde || (l.desde || 0) >= desde || (l.chamouRenata || 0) >= desde);
  const novos = L.filter(l => (l.desde || 0) >= desde && !l.ignorar);
  const chamou = L.filter(l => (l.chamouRenata || 0) >= desde);
  const esperando = L.filter(l => l.chamouRenata && !l.ignorar && l.historico.length && l.historico[l.historico.length - 1].de === 'cliente');
  const semResp = L.filter(l => !l.ignorar && !l.chamouRenata && l.historico.length && l.historico[l.historico.length - 1].de === 'renata' && (l.ultimaAtividade || 0) < Date.now() - 6 * 3600e3);
  const resp = L.reduce((n, l) => n + (l.respostas || []).filter(t => t >= desde).length, 0);
  const nome = l => `${l.nome || 'sem nome'}${l.numero ? ' (' + l.numero.replace(/^55/, '') + ')' : ''}`;
  const ultimaCli = l => { const m = [...l.historico].reverse().find(h => h.de === 'cliente'); return m ? m.texto.replace(/\[veio do anúncio[^\]]*\]\s*/, '').slice(0, 70) : ''; };
  const status = l => l.ignorar ? 'não era da casa' : l.chamouRenata ? '🚨 passei pra você' : l.visita ? '📅 visita' : (l.pausadoAte && Date.now() < l.pausadoAte) ? '👩 você está atendendo' : l.historico.length && l.historico[l.historico.length - 1].de === 'cliente' ? '⏳ aguardando resposta' : (l.followups ? `🔁 retorno ${l.followups}` : '💬 respondido, aguardando cliente');
  let t = `📊 *RELATÓRIO CASA EUSÉBIO*\n${new Date().toLocaleString('pt-BR', { timeZone: 'America/Fortaleza', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}\n\n`;
  t += `Clientes novos: ${novos.length}\nConversas com movimento: ${ativos.filter(l => !l.ignorar).length}\nMensagens que eu mandei: ${resp}\nPassei pra você: ${chamou.length}\n`;
  if (esperando.length) t += `\n🚨 *ESPERANDO VOCÊ* (${esperando.length}):\n` + esperando.map(l => `• ${nome(l)}: "${ultimaCli(l)}"`).join('\n') + '\n';
  const lista = ativos.filter(l => !l.ignorar).slice(-25);
  if (lista.length) t += `\n*Atendimentos:*\n` + lista.map(l => `• ${nome(l)} — ${status(l)}${ultimaCli(l) ? '\n   "' + ultimaCli(l) + '"' : ''}`).join('\n') + '\n';
  t += `\nClientes que não respondem há +6h: ${semResp.length} (eu mando retorno no dia seguinte)`;
  return t;
}
async function talvezRelatorio() {
  if (!sock?.user) return;
  const agora = new Date().toLocaleString('en-CA', { timeZone: 'America/Fortaleza', hour12: false });
  const [dia, hora] = [agora.slice(0, 10), agora.slice(12, 14)];
  for (const h of ['12', '20']) {
    const chave = dia + ' ' + h;
    if (hora === h && !rel.enviados[chave]) {
      rel.enviados[chave] = true;
      await avisarRenata(montarRelatorio(rel.ultimo));
      rel.ultimo = Date.now();
      try { fs.writeFileSync(REL_FILE, JSON.stringify(rel)); } catch {}
      log('relatório enviado', chave);
    }
  }
}
setInterval(() => talvezRelatorio().catch(e => log('ERRO relatório', e.message)), 60e3);

process.on('unhandledRejection', (e) => log('aviso:', e?.message || e, (e?.stack || '').split('\n').slice(1, 3).join(' | ').slice(0, 200)));
process.on('uncaughtException', (e) => log('erro:', e?.message || e));

async function iniciar(modoParear, numeroParear) {
  const { state, saveCreds } = await useMultiFileAuthState(path.join(DATA, 'sessao'));
  const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }));
  sock = makeWASocket({
    version, auth: state, logger: pino({ level: 'warn' }, pino.destination({ dest: path.join(DATA, 'baileys.log'), sync: false })),
    browser: Browsers.windows('Chrome'), markOnlineOnConnect: false, syncFullHistory: false, shouldSyncHistoryMessage: () => true,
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
      eu = jidNormalizedUser(sock.user.id); tentativas = 0;
      log('CONECTADO como', eu);
      if (modoParear) {
        console.log('\n✅ CONECTADO! Agora estou recebendo as conversas antigas. Espere, pode levar de 3 a 7 minutos...');
        const ini = Date.now();
        while (Date.now() - ini < 420000) { await dormir(5000); if (ultimoHistorico && Date.now() - ultimoHistorico > 60000) break; if (!ultimoHistorico && Date.now() - ini > 180000) break; }
        const n = montarLeadsDoHistorico();
        fs.writeFileSync(path.join(DATA, 'revisar.flag'), '1');
        console.log(`Conversas do anúncio encontradas: ${n}`);
        process.exit(0);
      }
      await avisarRenata('▶️ Atendente da Casa Eusébio LIGADO. Mande #ajuda para ver os comandos.');
      const flag = path.join(DATA, 'revisar.flag');
      if (fs.existsSync(flag)) { fs.unlinkSync(flag); setTimeout(() => { montarLeadsDoHistorico(); revisarPendentes().catch(e => log('ERRO revisão', e.message)); }, 20000); }
    }
    if (u.connection === 'close') {
      const code = u.lastDisconnect?.error?.output?.statusCode;
      log('conexão caiu', code);
      if (code === DisconnectReason.loggedOut) { log('DESCONECTADO pelo celular. Precisa parear de novo.'); process.exit(1); }
      if (modoParear && code === DisconnectReason.restartRequired) { console.log('Código aceito, finalizando a conexão...'); return iniciar(modoParear, numeroParear); }
      tentativas = (tentativas || 0) + 1; setTimeout(() => iniciar(modoParear, numeroParear), Math.min(60000, 5000 * tentativas));
    }
  });
  sock.ev.on('messaging-history.set', ({ messages }) => { guardarHistorico(messages); log('histórico recebido', (messages || []).length, 'mensagens'); });
  sock.ev.on('labels.association', ({ association, type }) => {
    if (!association || association.type !== 'chat' || !labelCasa || String(association.labelId) !== String(labelCasa)) return;
    if (type === 'remove') chatsEtiquetados.delete(association.chatId); else chatsEtiquetados.add(association.chatId);
    try { fs.writeFileSync(path.join(DATA, 'etiquetados.json'), JSON.stringify([...chatsEtiquetados])); } catch {}
  });
  sock.ev.on('labels.edit', (l) => { if (!l.deleted && /casa eus[eé]bio/i.test(l.name || '')) { labelCasa = l.id; try { fs.writeFileSync(LABEL_FILE, String(l.id)); } catch {} log('etiqueta Casa Eusébio', l.id); } });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    for (const msg of messages) {
      const j = msg.key?.remoteJid || '';
      if (!msg.key?.fromMe && !j.endsWith('@g.us') && !j.includes('broadcast') && !j.endsWith('@newsletter')) {
        const m = msg.message || {};
        const chaves = Object.keys(m).join(',');
        const temCtx = JSON.stringify(m).includes('contextInfo');
        const temAd = !!anuncioDe(msg);
        log('DIAG chegou', type, j.split('@')[1] || '', 'tipos:', chaves || '(vazio)', 'ctx:', temCtx, 'anuncio:', temAd, 'stub:', msg.messageStubType || '');
      }
    }
    if (type !== 'notify') return;
    for (const msg of messages) {
      try {
        const jid = msg.key.remoteJid;
        if (!jid || jid.endsWith('@g.us') || jid === 'status@broadcast' || jid.endsWith('@newsletter') || jid.endsWith('@broadcast')) continue;
        const texto = textoDe(msg);
        // Comandos da Renata: ela manda mensagem para ela mesma
        if (msg.key.fromMe && eu && (jidNormalizedUser(jid) === eu || (sock.user?.lid && jidNormalizedUser(jid) === jidNormalizedUser(sock.user.lid)))) { if (texto.startsWith('#')) await comando(texto); continue; }
        if (msg.key.fromMe) {
          // Renata respondeu à mão numa conversa da casa: o robô para de responder ali
          if (leads[jid] && !enviadosPeloBot.has(msg.key.id)) {
            leads[jid].historico.push({ de: 'renata', texto: texto || `[${tipoDe(msg)}]`, quando: agoraTxt() });
            leads[jid].pausadoAte = Date.now() + CFG.pausaHoras * 3600e3; leads[jid].ultimaAtividade = Date.now(); salvar();
            clearTimeout(timers[jid]);
            log('Renata assumiu', jid);
          }
          continue;
        }
        // Mensagem de cliente
        let pn = (msg.key.remoteJidAlt && msg.key.remoteJidAlt.endsWith('@s.whatsapp.net')) ? jidNormalizedUser(msg.key.remoteJidAlt) : (jid.endsWith('@s.whatsapp.net') ? jid : null);
        if (!pn && jid.endsWith('@lid')) { try { const r = await sock.signalRepository?.lidMapping?.getPNForLID?.(jid); if (r) pn = jidNormalizedUser(r); } catch {} }
        if (!leads[jid] && pn && leads[pn]) { leads[jid] = { ...leads[pn], jid, numero: pn.split('@')[0] }; delete leads[pn]; salvar(); }
        let lead = leads[jid];
        if (!lead && pn) {
          // conversa que já existia antes: olha o histórico guardado e a etiqueta
          const hist = historicoDoNumero(pn);
          const etiq = chatsEtiquetados.has(jid) || chatsEtiquetados.has(pn);
          const textoTodo = hist.map(h => h.texto).join(' ') + ' ' + texto;
          if (etiq) {
            lead = leads[jid] = { jid, numero: pn.split('@')[0], nome: msg.pushName || '', historico: hist, desde: Date.now(), origem: etiq ? 'etiqueta' : 'historico' };
            log('conversa antiga da casa reconhecida', jid, lead.origem, hist.length, 'msgs');
            etiquetar(jid).catch(() => {});
          }
        }
        if (!lead) {
          const origem = ehLeadDaCasa(msg);
          const adx = anuncioDe(msg);
          if (adx) log('mensagem de anúncio, título:', JSON.stringify((adx.title || '').slice(0, 60)), 'corpo:', JSON.stringify((adx.body || '').slice(0, 60)), origem ? '=> CASA' : '=> outro anúncio');
          let origemFinal = origem;
          if (!origemFinal && texto && PALAVRAS_AMPLAS.test(texto)) origemFinal = 'palavras'; // a IA confere se é mesmo sobre a casa
          if (!origemFinal) continue; // NÃO é da casa: ignora sem olhar
          lead = leads[jid] = { jid, numero: pn ? pn.split('@')[0] : '', nome: msg.pushName || '', historico: pn ? historicoDoNumero(pn) : [], desde: Date.now(), origem: origemFinal };
          log('novo cliente da casa', jid, lead.origem);
          etiquetar(jid).catch(() => {});
        }
        if (lead.ignorar) continue;
        if (msg.pushName && !lead.nome) lead.nome = msg.pushName;
        const tipo = tipoDe(msg);
        const ad = anuncioDe(msg);
        lead.historico.push({ de: 'cliente', texto: (ad ? `[veio do anúncio "${ad.title || ''}"] ` : '') + (texto || `[mandou ${tipo}]`), quando: agoraTxt() });
        lead.ultimaAtividade = Date.now(); lead.followups = 0; lead.retorno = 0; lead.tentativasPend = 0;
        salvar();
        if (tipo === 'audio' && !texto) await avisarRenata(`${lead.nome || lead.numero} mandou um ÁUDIO. Eu não consigo ouvir, escute você, por favor.`);
        agendar(jid);
      } catch (e) { log('ERRO mensagem', e.message); }
    }
  });
}

module.exports = { guardarHistorico, montarLeadsDoHistorico, ehLeadDaCasa, analisar, calendarioTexto, textoDe, tipoDe, iniciar };

if (require.main === module) {
  const i = process.argv.indexOf('--parear');
  if (i > 0) { const a = process.argv[i + 1] || 'qr'; iniciar(true, a === 'qr' ? 'qr' : a.replace(/\D/g, '')); }
  else {
    if (!process.env.ANTHROPIC_API_KEY) { console.error('Falta a chave ANTHROPIC_API_KEY no arquivo .env'); process.exit(1); }
    iniciar(false);
  }
}
