// ============================================================================
// Projeto Timeline — fotos que chegam sozinhas pelo Dropbox
// ============================================================================
// O iPhone manda cada foto nova para a pasta "Camera Uploads" do Dropbox.
// De tempos em tempos (pg_cron) esta função:
//   1. pede ao Dropbox duas versões reduzidas de cada foto (2048 px e 256 px),
//   2. guarda as duas no Storage do Supabase,
//   3. cria uma linha em foto_pendente (a fila de moderação),
//   4. apaga a foto do Dropbox — ele é só passagem.
// O original continua no Google Fotos / no iPhone.
//
// Ações (POST, corpo JSON):
//   { acao: 'conectar', code, verifier, redirect_uri, app_key }  -> usuário logado
//   { acao: 'buscar' }  -> usuário logado (só a conta dele) ou o agendador
//                          (cabeçalho x-cron-secret, todas as contas)
// ============================================================================

import { createClient } from 'npm:@supabase/supabase-js@2';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const admin = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-secret',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

const IMAGEM = /\.(jpe?g|png|heic|heif|tiff?|webp|gif|bmp)$/i;
const POR_RODADA = 150;         // fotos por conta a cada execução
const EM_PARALELO = 5;          // fotos processadas ao mesmo tempo
const MAX_ESPERANDO = 600;      // fotos na fila de uma vez (~240 MB), protege o 1 GB grátis
const ORCAMENTO_MS = 100_000;   // para antes do limite de tempo da função
const FUSO = 'America/Sao_Paulo'; // nomes do Camera Uploads vêm na hora local

// ------------------------------------------------------------------ Dropbox --
async function tokenDropbox(params: Record<string, string>) {
  const r = await fetch('https://api.dropboxapi.com/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Dropbox recusou o token: ' + (d.error_description || d.error || r.status));
  return d;
}

async function rpc(token: string, rota: string, corpo?: unknown) {
  const r = await fetch('https://api.dropboxapi.com/2/' + rota, {
    method: 'POST',
    headers: corpo === undefined
      ? { Authorization: 'Bearer ' + token }
      : { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: corpo === undefined ? undefined : JSON.stringify(corpo),
  });
  const txt = await r.text();
  if (!r.ok) throw new Error(`${rota}: ${r.status} ${txt.slice(0, 300)}`);
  return txt ? JSON.parse(txt) : null;
}

async function miniatura(token: string, id: string, size: string) {
  const r = await fetch('https://content.dropboxapi.com/2/files/get_thumbnail_v2', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + token,
      'Dropbox-API-Arg': JSON.stringify({
        resource: { '.tag': 'path', path: id }, format: 'jpeg', size, mode: 'bestfit',
      }),
    },
  });
  if (!r.ok) throw new Error(`miniatura ${size}: ${r.status} ${(await r.text()).slice(0, 200)}`);
  return new Uint8Array(await r.arrayBuffer());
}

// Largura e altura de um JPEG, lidas do cabeçalho SOF.
function tamanhoJpeg(b: Uint8Array): [number, number] | null {
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) { i++; continue; }
    const m = b[i + 1];
    const len = (b[i + 2] << 8) | b[i + 3];
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc)
      return [(b[i + 7] << 8) | b[i + 8], (b[i + 5] << 8) | b[i + 6]];
    i += 2 + len;
  }
  return null;
}

// Hora local de São Paulo -> instante. Considera o horário de verão que o
// Brasil teve até 2019 (foto de fevereiro de 2016 é -02:00, não -03:00).
function horaLocal(a: number, me: number, d: number, h: number, mi: number, se: number) {
  const ingenuo = Date.UTC(a, me - 1, d, h, mi, se);
  let ms = ingenuo + 3 * 3600_000;
  for (let i = 0; i < 2; i++) {
    const nome = new Intl.DateTimeFormat('en-US', { timeZone: FUSO, timeZoneName: 'longOffset' })
      .formatToParts(new Date(ms)).find(p => p.type === 'timeZoneName')?.value || 'GMT-03:00';
    const o = /GMT([+-])(\d{2}):?(\d{2})?/.exec(nome);
    const off = o ? (o[1] === '-' ? -1 : 1) * (+o[2] * 60 + +(o[3] || 0)) : -180;
    ms = ingenuo - off * 60_000;
  }
  return ms;
}

// Data em que a foto foi tirada: EXIF (via Dropbox) → nome do arquivo → envio.
function dataDaFoto(e: any): { ms: number; fonte: string } {
  const tt = e.media_info?.metadata?.time_taken;
  if (tt) { const ms = Date.parse(tt); if (!isNaN(ms)) return { ms, fonte: 'exif' }; }
  const m = /(\d{4})-(\d{2})-(\d{2}) (\d{2})\.(\d{2})\.(\d{2})/.exec(e.name);
  if (m) {
    const ms = horaLocal(+m[1], +m[2], +m[3], +m[4], +m[5], +m[6]);
    if (!isNaN(ms)) return { ms, fonte: 'nome do arquivo' };
  }
  return { ms: Date.parse(e.client_modified || e.server_modified), fonte: 'data do envio' };
}

// --------------------------------------------------------------- buscar ----
async function buscarConta(c: any, inicio: number) {
  const ownerId = c.owner_id;
  let importadas = 0, erros: string[] = [];
  try {
    const tok = await tokenDropbox({
      grant_type: 'refresh_token', refresh_token: c.refresh_token, client_id: c.app_key,
    });
    const at = tok.access_token as string;

    // Lista a pasta. Pasta ainda inexistente = nada a fazer.
    let lista: any;
    try {
      lista = await rpc(at, 'files/list_folder', { path: c.pasta, include_media_info: true, limit: 200 });
    } catch (err) {
      if (String(err).includes('not_found')) {
        // O Dropbox traduz o nome da pasta (ex.: "Uploads de câmera").
        // Procura na raiz uma pasta com "câmera"/"camera" no nome e passa a usá-la.
        const raiz = await rpc(at, 'files/list_folder', { path: '', limit: 2000 });
        const achada = raiz.entries.find((x: any) => x['.tag'] === 'folder' && /c[aâ]mera|camera/i.test(x.name));
        if (achada) {
          await admin.from('dropbox_conexao').update({ pasta: achada.path_display }).eq('owner_id', ownerId);
          return buscarConta({ ...c, pasta: achada.path_display }, inicio);
        }
        await admin.from('dropbox_conexao').update({ ultima_busca: new Date().toISOString(), ultimo_erro: null }).eq('owner_id', ownerId);
        return { owner: ownerId, importadas: 0, aviso: 'pasta ainda não existe', pastas_na_raiz: raiz.entries.filter((x: any) => x['.tag'] === 'folder').map((x: any) => x.name).slice(0, 20) };
      }
      throw err;
    }
    const fotos: any[] = [];
    for (;;) {
      for (const e of lista.entries) if (e['.tag'] === 'file' && IMAGEM.test(e.name)) fotos.push(e);
      if (!lista.has_more || fotos.length >= 1000) break;
      lista = await rpc(at, 'files/list_folder/continue', { cursor: lista.cursor });
    }
    // Mais antigas primeiro, para a linha se preencher em ordem.
    fotos.sort((a, b) => dataDaFoto(a).ms - dataDaFoto(b).ms);

    // Fila cheia: as próximas esperam no Dropbox até ele moderar.
    const { count: esperando } = await admin.from('foto_pendente').select('id', { count: 'exact', head: true })
      .eq('owner_id', ownerId).eq('estado', 'pendente');
    const vagas = Math.max(0, Math.min(POR_RODADA, MAX_ESPERANDO - (esperando || 0)));

    const umaFoto = async (e: any) => {
      // Já importada antes (a exclusão no Dropbox falhou)? Só apaga de novo.
      const { data: ja } = await admin.from('foto_pendente').select('id')
        .eq('owner_id', ownerId).eq('origem', 'dropbox').eq('origem_id', e.id).maybeSingle();
      let nova = false;
      if (!ja) {
        const [grande, mini] = await Promise.all([
          miniatura(at, e.id, 'w2048h1536'), miniatura(at, e.id, 'w256h256'),
        ]);
        const base = `${ownerId}/dropbox/${crypto.randomUUID()}`;
        const up1 = await admin.storage.from('anexos').upload(base + '.jpg', grande, { contentType: 'image/jpeg' });
        if (up1.error) throw up1.error;
        const up2 = await admin.storage.from('thumbs').upload(base + '-mini.jpg', mini, { contentType: 'image/jpeg' });
        if (up2.error) throw up2.error;
        const dim = tamanhoJpeg(grande);
        const { ms, fonte } = dataDaFoto(e);
        const ins = await admin.from('foto_pendente').insert({
          owner_id: ownerId, origem: 'dropbox', origem_id: e.id,
          nome: e.name, ts_ms: ms, ts_fonte: fonte,
          caminho_grande: base + '.jpg', caminho_mini: base + '-mini.jpg',
          bytes: grande.length, largura: dim?.[0] ?? null, altura: dim?.[1] ?? null,
        });
        if (ins.error) throw ins.error;
        nova = true;
      }
      await rpc(at, 'files/delete_v2', { path: e.id });
      return nova;
    };

    // De EM_PARALELO em EM_PARALELO: o Dropbox esvazia rápido o bastante para
    // acompanhar o iPhone subindo o rolo inteiro.
    const alvo = fotos.slice(0, vagas);
    for (let i = 0; i < alvo.length; i += EM_PARALELO) {
      if (Date.now() - inicio > ORCAMENTO_MS || erros.length >= 5) break;
      const lote = alvo.slice(i, i + EM_PARALELO);
      const res = await Promise.allSettled(lote.map(umaFoto));
      res.forEach((r, k) => {
        if (r.status === 'fulfilled') { if (r.value) importadas++; }
        else erros.push(`${lote[k].name}: ${String((r.reason as Error)?.message || r.reason).slice(0, 200)}`);
      });
    }
    await admin.from('dropbox_conexao').update({
      ultima_busca: new Date().toISOString(),
      ultimo_erro: erros.length ? erros.join(' | ').slice(0, 1000) : null,
      total_importadas: (c.total_importadas || 0) + importadas,
    }).eq('owner_id', ownerId);
    return { owner: ownerId, importadas, restantes: Math.max(0, fotos.length - importadas), fila_cheia: vagas === 0, erros };
  } catch (err) {
    const msg = String((err as Error)?.message || err).slice(0, 1000);
    await admin.from('dropbox_conexao').update({ ultima_busca: new Date().toISOString(), ultimo_erro: msg }).eq('owner_id', ownerId);
    return { owner: ownerId, importadas, erro: msg };
  }
}

// ------------------------------------------------------------------- HTTP ----
Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json({ erro: 'use POST' }, 405);
  const inicio = Date.now();
  const corpo = await req.json().catch(() => ({}));

  // Quem está chamando: o agendador (segredo) ou o próprio usuário (JWT).
  let doAgendador = false, userId: string | null = null;
  const segredo = req.headers.get('x-cron-secret');
  if (segredo) {
    const { data } = await admin.from('config_interna').select('valor').eq('chave', 'cron_secret').single();
    if (!data || data.valor !== segredo) return json({ erro: 'segredo inválido' }, 401);
    doAgendador = true;
  } else {
    const jwt = (req.headers.get('Authorization') || '').replace(/^Bearer /, '');
    const { data, error } = await admin.auth.getUser(jwt);
    if (error || !data?.user) return json({ erro: 'não autenticado' }, 401);
    userId = data.user.id;
  }

  if (corpo.acao === 'conectar') {
    if (!userId) return json({ erro: 'só o usuário conecta' }, 403);
    const { code, verifier, redirect_uri, app_key } = corpo;
    if (!code || !verifier || !redirect_uri || !app_key) return json({ erro: 'faltam dados' }, 400);
    try {
      const tok = await tokenDropbox({
        grant_type: 'authorization_code', code, code_verifier: verifier, client_id: app_key, redirect_uri,
      });
      if (!tok.refresh_token) return json({ erro: 'o Dropbox não mandou acesso permanente' }, 400);
      let email: string | null = null;
      try { email = (await rpc(tok.access_token, 'users/get_current_account'))?.email ?? null; } catch { /* opcional */ }
      const { error } = await admin.from('dropbox_conexao').upsert({
        owner_id: userId, app_key, refresh_token: tok.refresh_token, conta_email: email, ultimo_erro: null,
      });
      if (error) throw error;
      return json({ ok: true, conta_email: email });
    } catch (err) {
      return json({ erro: String((err as Error)?.message || err) }, 400);
    }
  }

  if (corpo.acao === 'buscar' || doAgendador) {
    let q = admin.from('dropbox_conexao').select('*');
    if (userId) q = q.eq('owner_id', userId);
    const { data: contas, error } = await q;
    if (error) return json({ erro: error.message }, 500);
    const resultados = [];
    for (const c of contas || []) resultados.push(await buscarConta(c, inicio));
    return json({ ok: true, resultados });
  }

  return json({ erro: 'ação desconhecida' }, 400);
});
