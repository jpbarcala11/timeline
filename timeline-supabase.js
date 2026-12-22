// ============================================================================
// Projeto Timeline — camada de dados no Supabase
// ============================================================================
// Substitui o IndexedDB mantendo a MESMA forma de documento que o app já usa.
// O protótipo continua pensando em { topics, events, lanes, off }; aqui dentro
// isso vira linhas nas 6 tabelas do banco.
//
// Só duas funções importam para o index.html:
//   store.pullDoc()      -> devolve o doc do jeito que hydrate() espera
//   store.pushDoc(doc)   -> grava o que mudou desde o último push
//
// Nada de render, lanes ou editor precisa saber que o Supabase existe.
// ============================================================================

import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';

export const SUPABASE_URL = 'https://hlsbymsckxzettbqsiqh.supabase.co';
export const SUPABASE_KEY = 'sb_publishable_YkIkfDJOGmb9VeYG1_wABA_KDydCRbS';

export const sb = createClient(SUPABASE_URL, SUPABASE_KEY);

// ---------------------------------------------------------------- tradução --
// O app fala done/tentative/confirmed. O banco fala registrado/planejado/
// confirmado/nao_ocorreu (que cobre também o plano que não aconteceu, P5).
const PARA_BANCO = { done:'registrado', tentative:'planejado', confirmed:'confirmado' };
const PARA_APP   = { registrado:'done', planejado:'tentative', confirmado:'confirmed',
                     nao_ocorreu:'tentative' };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const novoId = () =>
  (crypto.randomUUID ? crypto.randomUUID()
    : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
        const r = Math.random() * 16 | 0;
        return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
      }));

// uuid derivado de um texto: a mesma entrada devolve sempre o mesmo id.
// É o que torna a semeadura idempotente — semear duas vezes vira upsert das
// mesmas linhas em vez de um segundo conjunto paralelo.
function uuidDerivado(texto) {
  let h = 1779033703 ^ texto.length;
  for (let i = 0; i < texto.length; i++) {
    h = Math.imul(h ^ texto.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  const proximo = () => {
    h = Math.imul(h ^ (h >>> 16), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    return (h ^= h >>> 16) >>> 0;
  };
  const hex = n => n.toString(16).padStart(8, '0');
  const s = hex(proximo()) + hex(proximo()) + hex(proximo()) + hex(proximo());
  const variante = '89ab'[parseInt(s[16], 16) % 4];
  return `${s.slice(0,8)}-${s.slice(8,12)}-4${s.slice(13,16)}-${variante}${s.slice(17,20)}-${s.slice(20,32)}`;
}

// O banco usa uuid; o protótipo usava slugs ('viagem') e ids curtos ('e_ab12').
// Isto reescreve os ids antigos e conserta as referências.
//
// Com `semente`, os ids passam a vir do conteúdo em vez do acaso. Semear o
// exemplo duas vezes (duas abas, um reload no meio do primeiro salvamento)
// então grava as mesmas linhas, em vez de duplicar tudo.
export function normalizeDoc(doc, semente) {
  const mapa = new Map();
  const trocar = (id, chave) => {
    if (UUID_RE.test(id)) return id;
    if (!mapa.has(id)) mapa.set(id, semente ? uuidDerivado(semente + '|' + chave) : novoId());
    return mapa.get(id);
  };
  const topics = (doc.topics || []).map(t => ({ ...t, id: trocar(t.id, 'trilha:' + t.id) }));
  // Duas passadas: a primeira converte os ids das marcações, a segunda religa
  // `pai`. Numa passada só, uma tarefa citada antes da mãe apontaria para o id
  // antigo — e o insert falharia na chave estrangeira item_pai_id.
  const events = (doc.events || []).map(e => {
    const chave = `marcacao:${e.topic}:${e.t0}:${e.title}`;
    return {
      ...e,
      id: trocar(e.id, chave),
      topic: trocar(e.topic, 'trilha:' + e.topic),
      _paiAntigo: e.pai || null,
      att: (e.att || []).map((a, i) =>
        ({ ...a, id: trocar(a.id, `${chave}:anexo:${a.url || a.name || i}`) }))
    };
  });
  for (const e of events) {
    e.pai = e._paiAntigo ? (mapa.get(e._paiAntigo) || e._paiAntigo) : null;
    delete e._paiAntigo;
  }
  const lanes = (doc.lanes || []).map(l => l.map(id => trocar(id, 'trilha:' + id))).filter(l => l.length);
  const off = (doc.off || []).map(id => trocar(id, 'trilha:' + id));
  return { ...doc, topics, events, lanes, off };
}

// ----------------------------------------------------------------- sessão --
export const auth = {
  async user() {
    const { data } = await sb.auth.getUser();
    return data?.user ?? null;
  },
  // Login sem senha: o usuário recebe um link por e-mail.
  async entrar(email) {
    const { error } = await sb.auth.signInWithOtp({
      email,
      options: { emailRedirectTo: location.href.split('#')[0] }
    });
    if (error) throw error;
  },
  async sair() { await sb.auth.signOut(); },
  aoMudar(fn) { return sb.auth.onAuthStateChange((_e, s) => fn(s?.user ?? null)); }
};

// ---------------------------------------------------------------- storage --
const BUCKET_ORIGINAIS = 'anexos';
const BUCKET_MINIATURAS = 'thumbs';
const TAM_MINIATURA = 96;

// Regra de ouro da seção 4.1: a miniatura vive sempre no Supabase, mesmo quando
// o original está noutro lugar. A timeline só desenha miniatura.
async function gerarMiniatura(file) {
  if (!file.type.startsWith('image/')) return null;
  try {
    const bitmap = await createImageBitmap(file);
    const escala = Math.min(TAM_MINIATURA / bitmap.width, TAM_MINIATURA / bitmap.height, 1);
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(bitmap.width * escala));
    c.height = Math.max(1, Math.round(bitmap.height * escala));
    c.getContext('2d').drawImage(bitmap, 0, 0, c.width, c.height);
    bitmap.close?.();
    return await new Promise(r => c.toBlob(r, 'image/webp', 0.8));
  } catch { return null; }
}

// A policy do bucket só olha a primeira pasta do caminho (o id do usuário),
// então não é preciso saber a marcação de antemão.
export async function enviarArquivo(file, userId) {
  const base = `${userId}/${novoId()}`;
  const nome = (file.name || 'arquivo').replace(/[^\w.\-]/g, '_');
  const caminho = `${base}-${nome}`;

  const up = await sb.storage.from(BUCKET_ORIGINAIS)
    .upload(caminho, file, { contentType: file.type, upsert: false });
  if (up.error) throw up.error;

  let thumbPath = null;
  const mini = await gerarMiniatura(file);
  if (mini) {
    thumbPath = `${base}-thumb.webp`;
    const t = await sb.storage.from(BUCKET_MINIATURAS)
      .upload(thumbPath, mini, { contentType: 'image/webp', upsert: true });
    if (t.error) thumbPath = null;
  }
  return { ref: caminho, thumbPath, mime: file.type, bytes: file.size };
}

// URLs assinadas: os buckets são privados, então nada é servido publicamente.
const cacheUrl = new Map();
// Os links valem 12 h, mas o cache só os reaproveita por metade disso. Assim,
// quando renovarUrls roda (de 15 em 15 min e ao voltar para a aba), troca os
// links com folga, antes de vencerem. Antes eles valiam 1 h e nunca eram
// renovados: com a aba aberta mais de uma hora, todas as fotos quebravam.
const VALIDADE_URL = 12 * 3600;
export async function urlDe(bucket, caminho, segundos = VALIDADE_URL) {
  if (!caminho) return null;
  const chave = bucket + '|' + caminho;
  const agora = Date.now();
  const hit = cacheUrl.get(chave);
  if (hit && hit.exp > agora) return hit.url;
  const { data, error } = await sb.storage.from(bucket).createSignedUrl(caminho, segundos);
  if (error) return null;
  cacheUrl.set(chave, { url: data.signedUrl, exp: agora + segundos * 500 });
  return data.signedUrl;
}

// ------------------------------------------------- linhas do banco (1 lugar) --
// pullDoc e pushDoc precisam produzir EXATAMENTE a mesma forma de linha, senão
// o diff acha que tudo mudou — e, pior, nunca detecta o que foi apagado.
const linhaTrilha = (t, i, off, uid) => ({
  id: t.id, owner_id: uid, nome: t.name, cor: t.color || '#5b8dee',
  ordem: i, visivel: !off.includes(t.id)
});

export const linhaMarcacao = (e, uid) => ({
  id: e.id, owner_id: uid, trilha_id: e.topic,
  ts_ms: e.t0, fim_ms: e.t1 ?? null,
  titulo: e.title || '(sem título)',
  descricao: e.desc || null,
  tipo: e.kind || 'acontecimento',
  estado: PARA_BANCO[e.status] || 'registrado',
  // A cor de destaque mora em metadados.cor. O upsert troca o jsonb inteiro,
  // então o que mais houver ali (e.meta) volta junto para não se perder.
  metadados: { ...(e.meta || {}), ...(e.cor ? { cor: e.cor } : {}) },
  // Visão de projetos. Numa marcação comum tudo isto é null, e a linha fica
  // idêntica à de antes — inclusive para o diff, que compara por igualdade.
  item_pai_id:    e.pai ?? null,
  estado_item:    e.estadoItem ?? null,
  estimativa_min: e.estimativaMin ?? null,
  responsavel_id: e.responsavel ?? null,
  entregue_em_ms: e.entregueEm ?? null
});

// O inverso: separa a cor do resto dos metadados.
export const lerMetadados = md => {
  const { cor = null, ...meta } = md || {};
  return { cor, meta: Object.keys(meta).length ? meta : null };
};

const linhaAnexo = (a, marcacaoId, uid) => {
  const ehLink = a.type === 'link';
  return {
    id: a.id, marcacao_id: marcacaoId, owner_id: uid,
    provider: ehLink ? 'link_externo' : (a._provider || 'supabase'),
    ref: ehLink ? (a.url || '') : (a._ref || ''),
    thumb_path: a._thumb || null,
    mime: a.mime || null,
    bytes: a.size || null,
    disponivel: !a.missing,
    metadados: { name: a.name || '' }
  };
};

// ------------------------------------------------------------------ leitura --
// O Supabase entrega no máximo 1000 linhas por pedido. Sem isto, passando de
// 1000 fotos, o app só via as 1000 mais antigas e o resto sumia da linha
// (continuava salvo no banco). Busca de 1000 em 1000 até acabar.
async function todasAsLinhas(consulta) {
  const PAGINA = 1000, data = [];
  for (let de = 0; ; de += PAGINA) {
    const r = await consulta().range(de, de + PAGINA - 1);
    if (r.error) return r;
    data.push(...r.data);
    if (r.data.length < PAGINA) return { data, error: null };
  }
}

export async function pullDoc() {
  const user = await auth.user();
  if (!user) return null;

  const [tr, mc, ax, hi] = await Promise.all([
    todasAsLinhas(() => sb.from('trilha').select('*').order('ordem').order('id')),
    todasAsLinhas(() => sb.from('marcacao').select('*').order('ts_ms').order('id')),
    todasAsLinhas(() => sb.from('anexo').select('*').order('id')),
    sb.from('historia').select('id,nome,eh_padrao,historia_trilha(trilha_id,lane,ordem)')
      .eq('eh_padrao', true).maybeSingle()
  ]);
  for (const r of [tr, mc, ax, hi]) if (r.error) throw r.error;
  if (!tr.data.length) return null;            // conta vazia: o app segue com o demo

  const anexosPorMarcacao = new Map();
  for (const a of ax.data) {
    if (!anexosPorMarcacao.has(a.marcacao_id)) anexosPorMarcacao.set(a.marcacao_id, []);
    anexosPorMarcacao.get(a.marcacao_id).push({
      id: a.id,
      // O app distingue 'image' de 'file' para decidir o que desenhar. Devolver
      // sempre 'file' fazia toda foto voltar da nuvem sem miniatura nenhuma.
      type: a.provider === 'link_externo' ? 'link'
            : ((a.mime || '').startsWith('image/') ? 'image' : 'file'),
      name: a.metadados?.name ?? (a.ref || '').split('/').pop(),
      url: a.provider === 'link_externo' ? a.ref : undefined,
      mime: a.mime || undefined,
      size: a.bytes || undefined,
      _ref: a.ref,
      _thumb: a.thumb_path || null,
      _provider: a.provider
    });
  }

  const events = mc.data.map(m => ({
    ...lerMetadados(m.metadados),
    id: m.id, topic: m.trilha_id, title: m.titulo,
    t0: Number(m.ts_ms), t1: m.fim_ms == null ? null : Number(m.fim_ms),
    status: PARA_APP[m.estado] || 'done',
    kind: m.tipo === 'acontecimento' ? '' : (m.tipo || ''),
    desc: m.descricao || '',
    att: anexosPorMarcacao.get(m.id) || [],
    pai:           m.item_pai_id ?? null,
    estadoItem:    m.estado_item ?? null,
    estimativaMin: m.estimativa_min ?? null,
    responsavel:   m.responsavel_id ?? null,
    entregueEm:    m.entregue_em_ms == null ? null : Number(m.entregue_em_ms)
  }));

  const topics = tr.data.map(t => ({ id: t.id, name: t.nome, color: t.cor }));
  const off = tr.data.filter(t => !t.visivel).map(t => t.id);

  let lanes = null;
  const vinculos = hi.data?.historia_trilha || [];
  if (vinculos.length) {
    const porLane = new Map();
    for (const v of vinculos.slice().sort((a, b) => a.ordem - b.ordem)) {
      if (!porLane.has(v.lane)) porLane.set(v.lane, []);
      porLane.get(v.lane).push(v.trilha_id);
    }
    lanes = [...porLane.entries()].sort((a, b) => a[0] - b[0]).map(([, ids]) => ids);
  }

  const doc = { format:'timeline', version:7, savedAt:Date.now(), topics, events, lanes, off };

  // Semeia o cache do diff com o que acabou de ser lido. Sem isto, uma exclusão
  // feita logo após abrir o app não chegaria ao banco.
  const uid = user.id;
  ultimoEnvio.topics = new Map(topics.map((t, i) => [t.id, linhaTrilha(t, i, off, uid)]));
  ultimoEnvio.events = new Map(events.map(e => [e.id, linhaMarcacao(e, uid)]));
  ultimoEnvio.anexos = new Map();
  for (const e of events) for (const a of e.att || []) {
    const linha = linhaAnexo(a, e.id, uid);
    if (linha.ref) ultimoEnvio.anexos.set(a.id, linha);
  }
  ultimoEnvio.visao = lanes ? lanes.map(l => l.slice()) : null;

  return doc;
}

// ------------------------------------------------------------------ escrita --
// Só sobe o que mudou. Sem isto, cada tecla digitada reenviaria o documento
// inteiro — o que funciona com 25 eventos e derruba tudo com 25 mil.
let ultimoEnvio = { topics:new Map(), events:new Map(), anexos:new Map(), visao:null };
export function esquecerCache() {
  ultimoEnvio = { topics:new Map(), events:new Map(), anexos:new Map(), visao:null };
}

const igual = (a, b) => JSON.stringify(a) === JSON.stringify(b);

export async function pushDoc(doc) {
  const user = await auth.user();
  if (!user) throw new Error('sem sessão');
  const uid = user.id;

  // ---- trilhas ----
  const off = doc.off || [];
  const trilhasAgora = new Map();
  const trilhasParaGravar = [];
  (doc.topics || []).forEach((t, i) => {
    const linha = linhaTrilha(t, i, off, uid);
    trilhasAgora.set(t.id, linha);
    if (!igual(ultimoEnvio.topics.get(t.id), linha)) trilhasParaGravar.push(linha);
  });
  const trilhasRemovidas = [...ultimoEnvio.topics.keys()].filter(id => !trilhasAgora.has(id));

  if (trilhasParaGravar.length) {
    const { error } = await sb.from('trilha').upsert(trilhasParaGravar);
    if (error) throw error;
  }
  if (trilhasRemovidas.length) {
    const { error } = await sb.from('trilha').delete().in('id', trilhasRemovidas);
    if (error) throw error;
  }

  // ---- marcações ----
  const eventosAgora = new Map();
  const eventosParaGravar = [];
  for (const e of doc.events || []) {
    const linha = linhaMarcacao(e, uid);
    eventosAgora.set(e.id, linha);
    if (!igual(ultimoEnvio.events.get(e.id), linha)) eventosParaGravar.push(linha);
  }
  const eventosRemovidos = [...ultimoEnvio.events.keys()].filter(id => !eventosAgora.has(id));

  // Em lotes: o PostgREST tem limite de tamanho de requisição.
  for (let i = 0; i < eventosParaGravar.length; i += 500) {
    const { error } = await sb.from('marcacao').upsert(eventosParaGravar.slice(i, i + 500));
    if (error) throw error;
  }
  if (eventosRemovidos.length) {
    const { error } = await sb.from('marcacao').delete().in('id', eventosRemovidos);
    if (error) throw error;
  }

  // ---- anexos ----
  const anexosAgora = new Map();
  const anexosParaGravar = [];
  for (const e of doc.events || []) {
    for (const a of e.att || []) {
      const linha = linhaAnexo(a, e.id, uid);
      if (!linha.ref) continue;               // anexo ainda subindo: espera o próximo save
      anexosAgora.set(a.id, linha);
      if (!igual(ultimoEnvio.anexos.get(a.id), linha)) anexosParaGravar.push(linha);
    }
  }
  const anexosRemovidos = [...ultimoEnvio.anexos.keys()].filter(id => !anexosAgora.has(id));

  if (anexosParaGravar.length) {
    const { error } = await sb.from('anexo').upsert(anexosParaGravar);
    if (error) throw error;
  }
  if (anexosRemovidos.length) {
    const { error } = await sb.from('anexo').delete().in('id', anexosRemovidos);
    if (error) throw error;
  }

  // ---- visão (as linhas paralelas) ----
  const visao = (doc.lanes || []).map(l => l.slice());
  if (!igual(ultimoEnvio.visao, visao)) {
    let { data: h, error: e1 } = await sb.from('historia')
      .select('id').eq('eh_padrao', true).maybeSingle();
    if (e1) throw e1;
    if (!h) {
      const r = await sb.from('historia')
        .insert({ owner_id: uid, nome: 'Visão atual', eh_padrao: true })
        .select('id').single();
      if (r.error) throw r.error;
      h = r.data;
    }
    await sb.from('historia_trilha').delete().eq('historia_id', h.id);
    const vinculos = [];
    visao.forEach((lane, iLane) => lane.forEach((trilhaId, iPos) => {
      if (trilhasAgora.has(trilhaId))
        vinculos.push({ historia_id: h.id, trilha_id: trilhaId, lane: iLane, ordem: iPos });
    }));
    if (vinculos.length) {
      const { error } = await sb.from('historia_trilha').insert(vinculos);
      if (error) throw error;
    }
    ultimoEnvio.visao = visao;
  }

  ultimoEnvio.topics = trilhasAgora;
  ultimoEnvio.events = eventosAgora;
  ultimoEnvio.anexos = anexosAgora;

  return {
    trilhas: trilhasParaGravar.length, marcacoes: eventosParaGravar.length,
    anexos: anexosParaGravar.length,
    removidos: trilhasRemovidas.length + eventosRemovidos.length + anexosRemovidos.length
  };
}

export async function baixarArquivo(caminho) {
  const { data, error } = await sb.storage.from(BUCKET_ORIGINAIS).download(caminho);
  if (error) { console.error('não consegui baixar', caminho, error); return null; }
  return data;
}

// ------------------------------------------------------------- importação --
// Um .json exportado traz as fotos embutidas em doc.files (blobId -> data URL).
// No modo nuvem elas precisam ir para o Storage, senão o anexo sobe sem arquivo.
// É por aqui que os dados do modo local chegam à nuvem: Exportar, depois Importar.
export async function importarAnexos(doc, userId, aoProgredir) {
  const arquivos = doc.files || {};
  const ids = Object.keys(arquivos);
  if (!ids.length) return { enviados: 0, falhas: 0, orfaos: 0 };

  const porBlob = new Map();
  for (const e of doc.events || []) for (const a of e.att || []) {
    if (!a.blobId) continue;
    if (!porBlob.has(a.blobId)) porBlob.set(a.blobId, []);
    porBlob.get(a.blobId).push(a);
  }

  let enviados = 0, falhas = 0, orfaos = 0, i = 0;
  for (const blobId of ids) {
    i++;
    aoProgredir?.(i, ids.length);
    const alvos = porBlob.get(blobId);
    if (!alvos?.length) { orfaos++; continue; }   // arquivo sem dono: não sobe
    try {
      const blob = await (await fetch(arquivos[blobId])).blob();
      const nome = alvos[0].name || 'arquivo';
      const tipo = alvos[0].mime || blob.type || 'application/octet-stream';
      const r = await enviarArquivo(new File([blob], nome, { type: tipo }), userId);
      for (const a of alvos) {
        delete a.blobId;
        a._ref = r.ref; a._thumb = r.thumbPath; a._provider = 'supabase';
        a.mime = a.mime || r.mime; a.size = a.size || r.bytes;
        a.url = URL.createObjectURL(blob);
        a.missing = false;
      }
      enviados++;
    } catch (err) {
      // Estourar o limite de 1 GB cai aqui: o anexo fica marcado como indisponível
      // em vez de derrubar a importação inteira no meio.
      console.error('anexo não subiu:', blobId, err);
      for (const a of alvos) a.missing = true;
      falhas++;
    }
  }
  delete doc.files;
  return { enviados, falhas, orfaos };
}

// Resolve as URLs de exibição dos anexos guardados no Storage.
export async function resolverUrls(events) {
  // Pede as URLs em lotes de 500 por bucket, não uma por arquivo: com 2 mil
  // fotos eram 4 mil pedidos ao abrir o app.
  const pedidos = { [BUCKET_MINIATURAS]: new Map(), [BUCKET_ORIGINAIS]: new Map() };
  const quer = (bucket, caminho, fn) => {
    const m = pedidos[bucket];
    if (!m.has(caminho)) m.set(caminho, []);
    m.get(caminho).push(fn);
  };
  for (const e of events) for (const a of e.att || []) {
    if (a.type === 'link') continue;
    if (a._thumb) quer(BUCKET_MINIATURAS, a._thumb, u => { if (u) a.thumbUrl = u; });
    if (a._ref)   quer(BUCKET_ORIGINAIS, a._ref, u => { if (u) { a.url = u; a.missing = false; } else a.missing = true; });
  }
  const segundos = VALIDADE_URL, agora = Date.now(), jobs = [];
  for (const [bucket, m] of Object.entries(pedidos)) {
    const faltam = [];
    for (const [caminho, fns] of m) {
      const hit = cacheUrl.get(bucket + '|' + caminho);
      if (hit && hit.exp > agora) fns.forEach(f => f(hit.url)); else faltam.push(caminho);
    }
    for (let i = 0; i < faltam.length; i += 500) {
      const lote = faltam.slice(i, i + 500);
      jobs.push(sb.storage.from(bucket).createSignedUrls(lote, segundos).then(({ data, error }) => {
        const porCaminho = new Map();
        if (!error) for (const d of data || []) if (d.signedUrl && !d.error) porCaminho.set(d.path, d.signedUrl);
        for (const caminho of lote) {
          const u = porCaminho.get(caminho) || null;
          if (u) cacheUrl.set(bucket + '|' + caminho, { url: u, exp: agora + segundos * 500 });
          m.get(caminho).forEach(f => f(u));
        }
      }));
    }
  }
  await Promise.all(jobs);
}

// ============================================================================
// Fotos automáticas pelo Dropbox + fila de moderação
// ============================================================================
// O iPhone manda as fotos para o Dropbox; a função `dropbox` (Supabase) busca
// de 15 em 15 minutos, guarda uma versão reduzida e põe em foto_pendente.
// Aqui ficam: conectar a conta, ler a fila, aprovar e recusar.

// Chave pública do app do Dropbox (não é segredo: o PKCE dispensa o App secret).
export const DROPBOX_APP_KEY = 'x2ruzgue0jcwpxy';
const DROPBOX_REDIRECT = location.hostname === 'jpbarcala11.github.io'
  ? 'https://jpbarcala11.github.io/timeline/'
  : location.origin + location.pathname;

const b64url = buf => btoa(String.fromCharCode(...new Uint8Array(buf)))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function chamarFuncao(corpo) {
  const { data, error } = await sb.functions.invoke('dropbox', { body: corpo });
  if (error) {
    let msg = error.message;
    try { msg = (await error.context.json()).erro || msg; } catch { /* corpo sem json */ }
    throw new Error(msg);
  }
  return data;
}

export const dropbox = {
  configurado: () => !!DROPBOX_APP_KEY,

  // Passo 1: manda o usuário para o Dropbox autorizar.
  async conectar() {
    const verifier = b64url(crypto.getRandomValues(new Uint8Array(48)));
    const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
    const state = b64url(crypto.getRandomValues(new Uint8Array(12)));
    sessionStorage.setItem('dropbox_pkce', JSON.stringify({ verifier, state }));
    const q = new URLSearchParams({
      client_id: DROPBOX_APP_KEY, response_type: 'code', redirect_uri: DROPBOX_REDIRECT,
      code_challenge: challenge, code_challenge_method: 'S256',
      token_access_type: 'offline', state,
    });
    location.href = 'https://www.dropbox.com/oauth2/authorize?' + q;
  },

  // Passo 2: na volta, troca o código pelo acesso permanente (lá na função).
  // Devolve null se esta página não é a volta do Dropbox.
  async concluirSeVoltando() {
    const p = new URLSearchParams(location.search);
    const salvo = JSON.parse(sessionStorage.getItem('dropbox_pkce') || 'null');
    if (!salvo || p.get('state') !== salvo.state) return null;
    sessionStorage.removeItem('dropbox_pkce');
    history.replaceState(null, '', location.pathname + location.hash);
    if (p.get('error')) throw new Error('Autorização cancelada no Dropbox.');
    return chamarFuncao({
      acao: 'conectar', code: p.get('code'), verifier: salvo.verifier,
      redirect_uri: DROPBOX_REDIRECT, app_key: DROPBOX_APP_KEY,
    });
  },

  async status() {
    const { data, error } = await sb.from('dropbox_conexao')
      .select('pasta, conta_email, ultima_busca, ultimo_erro, total_importadas').maybeSingle();
    if (error) throw error;
    return data;
  },

  buscarAgora: () => chamarFuncao({ acao: 'buscar' }),

  async desconectar() {
    const u = await auth.user();
    const { error } = await sb.from('dropbox_conexao').delete().eq('owner_id', u.id);
    if (error) throw error;
  },
};

const LADO_APROVADA = 1600;   // lado maior da foto que vai para a linha

export const moderacao = {
  async listar(estado = 'pendente') {
    const { data, error } = await sb.from('foto_pendente')
      .select('id, nome, ts_ms, ts_fonte, caminho_grande, caminho_mini, largura, altura, estado')
      .eq('estado', estado).order('ts_ms', { ascending: true }).limit(2000);
    if (error) throw error;
    await Promise.all(data.map(async f => { f.miniUrl = await urlDe(BUCKET_MINIATURAS, f.caminho_mini); }));
    return data;
  },

  async contar() {
    const { count, error } = await sb.from('foto_pendente')
      .select('id', { count: 'exact', head: true }).eq('estado', 'pendente');
    if (error) throw error;
    return count || 0;
  },

  urlGrande: f => urlDe(BUCKET_ORIGINAIS, f.caminho_grande),

  // Baixa a versão da fila e entrega um File de até 1600 px, pronto para
  // seguir o mesmo caminho de uma foto arrastada (makeAtt no index.html).
  async arquivoParaAprovar(f) {
    const { data: blob, error } = await sb.storage.from(BUCKET_ORIGINAIS).download(f.caminho_grande);
    if (error) throw error;
    const bmp = await createImageBitmap(blob);
    const k = Math.min(1, LADO_APROVADA / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas');
    c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    bmp.close?.();
    const out = await new Promise(r => c.toBlob(r, 'image/webp', 0.82));
    const nome = f.nome.replace(/\.[^.]+$/, '') + '.webp';
    return new File([out || blob], nome, { type: out ? 'image/webp' : 'image/jpeg', lastModified: f.ts_ms });
  },

  // Depois de aprovada ou recusada, a versão grande da fila sai do Storage.
  // A miniatura de 256 px fica: é o registro de que a foto existiu.
  async decidir(fotos, estado) {
    const caminhos = fotos.map(f => f.caminho_grande).filter(Boolean);
    if (caminhos.length) await sb.storage.from(BUCKET_ORIGINAIS).remove(caminhos);
    const { error } = await sb.from('foto_pendente')
      .update({ estado, caminho_grande: null, decidido_em: new Date().toISOString() })
      .in('id', fotos.map(f => f.id));
    if (error) throw error;
  },
};
