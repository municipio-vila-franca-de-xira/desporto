// admin.html: the managers' requests to add a document, the documents, access
// codes and the record of actions. the page only asks: what an admin may do is decided by the
// database (14_admin_actions.sql, 21_document_management.sql). a session that
// is not an admin gets nothing back.
//
// needs vendor/supabase.js and js/config.js loaded first.

const db = supabase.createClient(SUPABASE_URL, SUPABASE_KEY);

const Admin = {
  me: null,
  refused: false,
  readers: [],
  requests: [],
  docs: [],

  // the record, one page at a time
  log: [],
  logTotal: 0,
  logPage: 0,
  logSize: 50,
  logWho: '',
  logKind: '',

  roleNames: { reader: 'Leitor', manager: 'Gestor', admin: 'Admin' },
  roleOrder: { admin: 0, manager: 1, reader: 2 },
  // the ones waiting for an answer first, then the authorizations not used yet
  requestOrder: { pending: 0, authorized: 1 },

  // the filter by kind of action, as the database writes them (in english).
  // a change of date carries the date in the action itself, so it goes by its start
  logKinds: {
    access: { any: ['enter', 'open document'] },
    pages: { any: ['read pages'] },
    notes: { any: ['add note', 'edit note', 'delete note', 'evaluate document', 'change evaluation', 'delete evaluation'] },
    suggestions: { any: ['send suggestion', 'hide suggestion', 'delete suggestion', 'answer suggestion'] },
    documents: { any: ['add document', 'withdraw document', 'restore document', 'delete document', 'request document', 'authorize document', 'refuse document', 'cancel document request'] },
    codes: { any: ['create codes', 'delete reader'] },
    dates: { starts: 'set valid until ' }
  },

  // false = no session, code expired, or not an admin
  async start() {
    const { data: { session } } = await db.auth.getSession();
    if (!session) return false;
    const { data: allowed, error } = await db.rpc('is_admin');
    // a clear "no" from the database, not a failed connection
    if (!error && !allowed) this.refused = true;
    if (error || !allowed) return false;
    const { data: id } = await db.rpc('current_reader_id');
    const { data: me } = await db.from('readers').select('id,label,role,valid_until').eq('id', id).single();
    if (!me) return false;
    this.me = me;
    await this.load();
    await this.loadLog();
    return true;
  },

  async load() {
    const readers = await db.from('readers').select('id,label,role,valid_until').order('label').range(0, 999);
    if (readers.error) throw readers.error;
    const requests = await db.from('document_requests')
      .select('id,requested_by,title,note,status,decided_by,decision_note,decided_at,created_at')
      .order('created_at', { ascending: false }).range(0, 199);
    if (requests.error) throw requests.error;
    const docs = await db.from('documents')
      .select('id,number,title,subtitle,storage_path,withdrawn_at,created_at')
      .order('number').range(0, 999);
    if (docs.error) throw docs.error;
    this.readers = readers.data.sort((a, b) =>
      (this.roleOrder[a.role] - this.roleOrder[b.role]) || a.label.localeCompare(b.label, 'pt', { numeric: true }));
    const place = (q) => (q.status in this.requestOrder ? this.requestOrder[q.status] : 2);
    this.requests = requests.data.sort((a, b) => (place(a) - place(b)) || b.created_at.localeCompare(a.created_at));
    this.docs = docs.data;
  },

  // activity_log is everything: what admins and managers did, what readers
  // wrote (never the text) and every entry and document opened. the database
  // gives it to admins only
  async loadLog() {
    let query = db.from('activity_log').select('source,id,created_at,actor,action,target', { count: 'exact' });
    if (this.logWho) query = query.ilike('actor', '%' + this.logWho + '%');
    const kind = this.logKinds[this.logKind];
    if (kind && kind.any) query = query.in('action', kind.any);
    if (kind && kind.starts) query = query.like('action', kind.starts + '%');
    const from = this.logPage * this.logSize;
    const { data, count, error } = await query
      .order('created_at', { ascending: false }).order('id', { ascending: false })
      .range(from, from + this.logSize - 1);
    if (error) throw error;
    this.log = data || [];
    this.logTotal = count || 0;
  },

  // the codes come back once, here. the database keeps only their hashes
  async create(howMany, role, until) {
    const { data, error } = await db.rpc('admin_create_readers', { how_many: howMany, reader_role: role, until });
    if (error) throw error;
    return data || [];
  },

  // renew = a later date. cancel = a date in the past. the code stays the same
  async setValidUntil(readerId, until) {
    const { error } = await db.rpc('admin_set_valid_until', { target_reader: readerId, until });
    if (error) throw error;
  },

  // removes the reader and everything they wrote
  async remove(readerId) {
    const { error } = await db.rpc('admin_delete_reader', { target_reader: readerId });
    if (error) throw error;
  },

  // answers a request that is waiting. a refusal carries the reason, which the manager reads
  async decide(requestId, allow, note) {
    const { error } = await db.rpc('admin_decide_document_request', { target: requestId, allow, note: note || '' });
    if (error) throw error;
  },

  // takes back an authorization that was not used yet
  async cancelRequest(requestId) {
    const { error } = await db.rpc('cancel_document_request', { target: requestId });
    if (error) throw error;
  },

  // off the readers' page. nothing is lost and it can be put back
  async withdrawDocument(docId) {
    const { error } = await db.rpc('withdraw_document', { target: docId });
    if (error) throw error;
  },

  async restoreDocument(docId) {
    const { error } = await db.rpc('admin_restore_document', { target: docId });
    if (error) throw error;
  },

  // what goes with a document when it is deleted
  async documentWork(docId) {
    const count = async (table) => {
      const { count: n, error } = await db.from(table).select('id', { count: 'exact', head: true }).eq('document_id', docId);
      if (error) throw error;
      return n || 0;
    };
    return { notes: await count('comments'), ratings: await count('ratings') };
  },

  // for good: the pdf first, then the row, so a failure half way can be tried
  // again. only a document that was withdrawn before; its notes and
  // evaluations go with it (the database does that)
  async deleteDocument(doc) {
    const file = await db.storage.from('documents').remove([doc.storage_path]);
    if (file.error) throw file.error;
    const { data, error } = await db.from('documents').delete()
      .eq('id', doc.id).not('withdrawn_at', 'is', null).select('id');
    if (error) throw error;
    if (!data || !data.length) throw new Error('no such withdrawn document');
  },

  // code entry on this page, for someone who came here without access.
  // 'ok' = may come in, 'role' = valid code without access here, 'wrong' = no such code
  async enter(code) {
    const { data: { session } } = await db.auth.getSession();
    if (!session) {
      const { error } = await db.auth.signInAnonymously();
      if (error) throw error;
    }
    const { data, error } = await db.rpc('redeem_code', { code });
    if (error) throw error;
    if (!data || !data.length) return 'wrong';
    const { data: allowed } = await db.rpc('is_admin');
    return allowed ? 'ok' : 'role';
  },

  async leave() {
    try { await db.auth.signOut({ scope: 'local' }); } catch (e) {}
    try {
      Object.keys(localStorage).filter((k) => k.startsWith('eval_sub_')).forEach((k) => localStorage.removeItem(k));
      for (const store of [sessionStorage, localStorage]) {
        store.removeItem('gestor_active');
        store.removeItem('vfx_auth_session');
      }
    } catch (e) {}
    location.href = 'index.html';
  }
};

// ---- the page ----

const $ = (id) => document.getElementById(id);

// same theme choice as the other pages
(function applyTheme() {
  let mode = 'auto';
  try { mode = localStorage.getItem('theme_mode') || 'auto'; } catch (e) {}
  const dark = mode === 'dark' || (mode === 'auto' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.classList.toggle('dark', dark);
})();

function stamp(iso) {
  const when = new Date(iso);
  return when.toLocaleDateString('pt-PT') + ' ' + when.toLocaleTimeString('pt-PT', { hour: '2-digit', minute: '2-digit' });
}

// last second of the chosen day, as the database wants it
function endOfDay(dateValue) {
  const [y, m, d] = dateValue.split('-').map(Number);
  return new Date(y, m - 1, d, 23, 59, 59);
}

function dateValue(date) {
  const two = (n) => String(n).padStart(2, '0');
  return date.getFullYear() + '-' + two(date.getMonth() + 1) + '-' + two(date.getDate());
}

function cell(text, className) {
  const td = document.createElement('td');
  td.textContent = text;
  if (className) td.className = className;
  return td;
}

function say(text, kind) {
  const box = $('pageMsg');
  box.textContent = text;
  box.className = 'msg ' + (kind || 'ok');
  box.hidden = !text;
}

// what the database answered, in words for the person
function explain(error) {
  const text = (error && error.message) || '';
  if (text.includes('admins only')) return 'O seu código já não tem permissões de admin. Entre de novo.';
  if (text.includes('not your own code')) return 'Não pode alterar nem eliminar o seu próprio código.';
  if (text.includes('no such reader')) return 'Este código já não existe. A lista foi atualizada.';
  if (text.includes('no such withdrawn document')) return 'Este documento já não está retirado: foi reposto ou eliminado. A lista foi atualizada.';
  if (text.includes('no such document')) return 'Este documento já foi retirado ou eliminado. A lista foi atualizada.';
  if (text.includes('no such waiting request') || text.includes('no such request')) return 'Este pedido já foi tratado ou cancelado. A lista foi atualizada.';
  if (text.includes('between 1 and 100')) return 'Pode criar entre 1 e 100 códigos de cada vez.';
  if (text.includes('must be in the future')) return 'A data tem de ser no futuro.';
  return 'Não foi possível concluir. Verifique a ligação e tente de novo.';
}

function drawReaders() {
  const body = $('readersBody');
  body.replaceChildren();
  const now = new Date();
  for (const r of Admin.readers) {
    const expired = new Date(r.valid_until) <= now;
    const tr = document.createElement('tr');
    tr.append(cell(r.label, 'strong'), cell(Admin.roleNames[r.role] || r.role), cell(stamp(r.valid_until)));

    const state = cell('');
    const badge = document.createElement('span');
    badge.className = 'badge ' + (expired ? 'off' : 'on');
    badge.textContent = expired ? 'Sem acesso' : 'Ativo';
    state.append(badge);
    tr.append(state);

    const actions = cell('', 'actions');
    if (r.id === Admin.me.id) {
      actions.textContent = 'O seu código';
      actions.classList.add('muted');
    } else {
      const button = (label, kind, handler) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'btn small ' + kind;
        b.textContent = label;
        b.setAttribute('aria-label', label + ' ' + r.label);
        b.addEventListener('click', handler);
        return b;
      };
      actions.append(button('Renovar', 'plain', () => ask('renew', r)));
      if (!expired) actions.append(button('Anular', 'plain', () => ask('cancel', r)));
      actions.append(button('Eliminar', 'danger', () => ask('delete', r)));
    }
    tr.append(actions);
    body.append(tr);
  }
  $('readersCount').textContent = Admin.readers.length + (Admin.readers.length === 1 ? ' código' : ' códigos');
}

function drawDocs() {
  const body = $('docsBody');
  body.replaceChildren();
  for (const d of Admin.docs) {
    const tr = document.createElement('tr');
    tr.append(cell('#' + String(d.number).padStart(2, '0'), 'strong'));

    const what = cell(d.title, 'text');
    if (d.subtitle) {
      const sub = document.createElement('small');
      sub.textContent = d.subtitle;
      what.append(sub);
    }
    tr.append(what);

    const state = cell('', 'text');
    const badge = document.createElement('span');
    badge.className = 'badge ' + (d.withdrawn_at ? 'off' : 'on');
    badge.textContent = d.withdrawn_at ? 'Retirado' : 'Ativo';
    state.append(badge);
    const when = document.createElement('small');
    when.textContent = d.withdrawn_at ? 'Retirado em ' + stamp(d.withdrawn_at) : 'Os leitores veem este documento';
    state.append(when);
    tr.append(state);

    const actions = cell('', 'actions');
    const button = (text, style, kind) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn small ' + style;
      b.textContent = text;
      b.setAttribute('aria-label', text + ': ' + d.title);
      b.addEventListener('click', () => askDoc(kind, d));
      return b;
    };
    if (d.withdrawn_at) actions.append(button('Repor', 'plain', 'restore'), button('Eliminar', 'danger', 'erase'));
    else actions.append(button('Retirar', 'plain', 'withdraw'));
    tr.append(actions);
    body.append(tr);
  }
  const out = Admin.docs.filter((d) => d.withdrawn_at).length;
  $('docsCount').textContent = Admin.docs.length + (Admin.docs.length === 1 ? ' documento' : ' documentos') +
    (out ? ', ' + out + (out === 1 ? ' retirado' : ' retirados') : '');
  $('docsEmpty').hidden = Admin.docs.length > 0;
  $('docsPanel').hidden = false;
}

function drawRequests() {
  const body = $('requestsBody');
  body.replaceChildren();
  const states = {
    pending: ['À espera', 'wait'],
    authorized: ['Autorizado', 'on'],
    refused: ['Recusado', 'no'],
    cancelled: ['Cancelado', 'off'],
    used: ['Publicado', 'off']
  };
  for (const q of Admin.requests) {
    const tr = document.createElement('tr');
    tr.append(cell(stamp(q.created_at)), cell(q.requested_by, 'strong'));

    const what = cell(q.title, 'text');
    if (q.note) {
      const note = document.createElement('small');
      note.textContent = 'Nota do gestor: ' + q.note;
      what.append(note);
    }
    tr.append(what);

    const [label, kind] = states[q.status] || [q.status, 'off'];
    const state = cell('', 'text');
    const badge = document.createElement('span');
    badge.className = 'badge ' + kind;
    badge.textContent = label;
    state.append(badge);
    if (q.decided_by) {
      const by = document.createElement('small');
      by.textContent = q.decided_by + ', ' + stamp(q.decided_at) + (q.decision_note ? '. Motivo: ' + q.decision_note : '');
      state.append(by);
    }
    tr.append(state);

    const actions = cell('', 'actions');
    const button = (text, style, handler) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn small ' + style;
      b.textContent = text;
      b.setAttribute('aria-label', text + ': ' + q.title + ', de ' + q.requested_by);
      b.addEventListener('click', handler);
      return b;
    };
    if (q.status === 'pending') {
      actions.append(button('Autorizar', 'primary', () => askRequest('authorize', q)), button('Recusar', 'danger', () => askRequest('refuse', q)));
    } else if (q.status === 'authorized') {
      actions.append(button('Cancelar autorização', 'plain', () => askRequest('unauthorize', q)));
    }
    tr.append(actions);
    body.append(tr);
  }
  const waiting = Admin.requests.filter((q) => q.status === 'pending').length;
  $('requestsCount').textContent = waiting ? waiting + ' à espera de resposta' : 'Nenhum à espera';
  $('requestsEmpty').hidden = Admin.requests.length > 0;
  $('requestsPanel').hidden = false;
}

// the database writes the actions in english; the page shows them in portuguese
function actionText(action) {
  const fixed = {
    'enter': 'Entrou na plataforma',
    'open document': 'Abriu documento',
    'read pages': 'Leu páginas',
    'add note': 'Escreveu nota',
    'edit note': 'Alterou nota',
    'delete note': 'Apagou nota',
    'evaluate document': 'Avaliou documento',
    'change evaluation': 'Alterou avaliação',
    'delete evaluation': 'Apagou avaliação',
    'send suggestion': 'Enviou sugestão',
    'hide suggestion': 'Retirou sugestão',
    'delete suggestion': 'Eliminou sugestão',
    'answer suggestion': 'Respondeu a sugestão',
    'create codes': 'Criou códigos',
    'delete reader': 'Eliminou código',
    'add document': 'Adicionou documento',
    'withdraw document': 'Retirou documento',
    'restore document': 'Repôs documento',
    'delete document': 'Eliminou documento',
    'request document': 'Pediu para adicionar documento',
    'authorize document': 'Autorizou documento',
    'refuse document': 'Recusou documento',
    'cancel document request': 'Cancelou pedido de documento'
  };
  if (fixed[action]) return fixed[action];
  if (action.startsWith('set valid until ')) return 'Mudou a validade para ' + action.slice(16) + ' (UTC)';
  return action;
}

// the pages read come as "title: 12 p. (3-18), 14 min", one line per person,
// document and day
function targetText(entry) {
  const target = entry.target || '';
  if (entry.action !== 'read pages') return target;
  const parts = target.match(/^(.*): (\d+) p\. \((\d+)-(\d+)\), (\d+) min$/);
  if (!parts) return target;
  const [, title, pages, first, last, minutes] = parts;
  const which = first === last ? 'página ' + first : pages + ' páginas, entre a ' + first + ' e a ' + last;
  return title + ': ' + which + ', ' + minutes + ' min';
}

// two names the database uses when there was no code behind the action
function actorText(actor) {
  if (actor === 'sql editor') return 'Editor SQL';
  if (actor === '(not recorded)') return '(sem registo)';
  return actor;
}

function drawLog() {
  const body = $('logBody');
  body.replaceChildren();
  for (const entry of Admin.log) {
    const tr = document.createElement('tr');
    tr.append(cell(stamp(entry.created_at)), cell(actorText(entry.actor), 'strong'), cell(actionText(entry.action)), cell(targetText(entry)));
    body.append(tr);
  }
  const filtered = Admin.logWho || Admin.logKind;
  const first = Admin.logPage * Admin.logSize;
  $('logCount').textContent = Admin.logTotal + (Admin.logTotal === 1 ? ' registo' : ' registos') + (filtered ? ' com este filtro' : '');
  $('logEmpty').textContent = filtered ? 'Não há registos com este filtro.' : 'Ainda não há ações registadas.';
  $('logEmpty').hidden = Admin.log.length > 0;
  $('logRange').textContent = Admin.log.length ? (first + 1) + ' a ' + (first + Admin.log.length) + ' de ' + Admin.logTotal : '';
  $('logNewer').disabled = Admin.logPage === 0;
  $('logOlder').disabled = first + Admin.log.length >= Admin.logTotal;
  $('logPager').hidden = Admin.logTotal <= Admin.logSize;
  $('logForm').hidden = false;
}

// another page of the record, or the same one with another filter
async function showLog(page) {
  Admin.logPage = page;
  try {
    await Admin.loadLog();
    drawLog();
  } catch (e) {
    console.error(e);
    say(explain(e), 'bad');
  }
}

function filterLog(event) {
  event.preventDefault();
  // the signs the database reads as "anything" are taken out of the name
  Admin.logWho = $('logWho').value.replace(/[%_*\\]/g, '').trim();
  $('logWho').value = Admin.logWho;
  Admin.logKind = $('logKind').value;
  showLog(0);
}

function clearLogFilter() {
  $('logWho').value = '';
  $('logKind').value = '';
  Admin.logWho = '';
  Admin.logKind = '';
  showLog(0);
}

async function refresh() {
  await Admin.load();
  await Admin.loadLog();
  drawRequests();
  drawDocs();
  drawReaders();
  drawLog();
}

// one dialog for the actions on a code, on a request and on a document
let pending = null;

function ask(kind, reader) {
  pending = { kind, reader };
  const texts = {
    renew: ['Renovar ' + reader.label, 'O código fica o mesmo e passa a valer até ao fim do dia escolhido.', 'Renovar'],
    cancel: ['Anular ' + reader.label, 'O código deixa de dar acesso a partir de agora. As notas e a avaliação desta pessoa ficam guardadas, e pode renovar o código mais tarde.', 'Anular código'],
    delete: ['Eliminar ' + reader.label, 'Esta pessoa deixa de poder entrar e o código não se recupera. O que escreveu não se perde: as notas, a avaliação, as sugestões e os acessos ficam guardados, em nome de "Eliminado" e um número. Se a ideia é só parar o acesso, use Anular.', 'Eliminar código']
  }[kind];
  $('askTitle').textContent = texts[0];
  $('askText').textContent = texts[1];
  $('askConfirm').textContent = texts[2];
  $('askConfirm').className = 'btn ' + (kind === 'delete' ? 'danger' : 'primary');
  $('askDateRow').hidden = kind !== 'renew';
  $('askNoteRow').hidden = true;
  $('askMsg').textContent = '';
  if (kind === 'renew') {
    const current = new Date(reader.valid_until);
    $('askDate').min = dateValue(new Date());
    $('askDate').value = current > new Date() ? dateValue(current) : $('newUntil').value;
  }
  $('askDialog').showModal();
}

// the same dialog, for a manager's request
function askRequest(kind, request) {
  pending = { kind, request };
  const from = request.requested_by;
  const texts = {
    authorize: ['Autorizar o pedido de ' + from, from + ' passa a poder adicionar um documento com o título «' + request.title + '». A autorização vale para um só documento e pode cancelá-la enquanto não for usada.', 'Autorizar'],
    refuse: ['Recusar o pedido de ' + from, 'O pedido para adicionar «' + request.title + '» fica recusado. ' + from + ' vê o motivo que escrever aqui e pode fazer um novo pedido.', 'Recusar pedido'],
    unauthorize: ['Cancelar a autorização de ' + from, from + ' deixa de poder adicionar «' + request.title + '». Para o fazer, terá de pedir de novo.', 'Cancelar autorização']
  }[kind];
  $('askTitle').textContent = texts[0];
  $('askText').textContent = texts[1];
  $('askConfirm').textContent = texts[2];
  $('askConfirm').className = 'btn ' + (kind === 'refuse' ? 'danger' : 'primary');
  $('askDateRow').hidden = true;
  $('askNoteRow').hidden = kind !== 'refuse';
  $('askNote').value = '';
  $('askMsg').textContent = '';
  $('askDialog').showModal();
}

// and for a document. before deleting, it says what readers left on it: that stays
async function askDoc(kind, doc) {
  let work = null;
  if (kind === 'erase') {
    try {
      work = await Admin.documentWork(doc.id);
    } catch (e) {
      console.error(e);
      say(explain(e), 'bad');
      return;
    }
  }
  pending = { kind, doc };
  const plural = (n, one, many) => n + ' ' + (n === 1 ? one : many);
  const texts = {
    withdraw: ['Retirar «' + doc.title + '»', 'O documento sai da página dos leitores a partir de agora. As notas, as avaliações e os acessos ficam guardados, e pode repô-lo mais tarde.', 'Retirar documento'],
    restore: ['Repor «' + doc.title + '»', 'O documento volta a aparecer na página dos leitores, com as notas e as avaliações que já tinha.', 'Repor documento'],
    erase: ['Eliminar «' + doc.title + '»', 'O documento e o PDF são apagados de vez e não se recuperam. ' +
      (work && (work.notes || work.ratings)
        ? 'O que os leitores lá deixaram fica guardado, com o título do documento: ' + plural(work.notes, 'nota', 'notas') + ' e ' + plural(work.ratings, 'avaliação', 'avaliações') + '.'
        : 'Não tem notas nem avaliações dos leitores.') +
      ' Os acessos e as páginas lidas ficam no registo.', 'Eliminar de vez']
  }[kind];
  $('askTitle').textContent = texts[0];
  $('askText').textContent = texts[1];
  $('askConfirm').textContent = texts[2];
  $('askConfirm').className = 'btn ' + (kind === 'erase' ? 'danger' : 'primary');
  $('askDateRow').hidden = true;
  $('askNoteRow').hidden = true;
  $('askMsg').textContent = '';
  $('askDialog').showModal();
}

async function confirmDoc(kind, doc) {
  $('askConfirm').disabled = true;
  try {
    if (kind === 'withdraw') await Admin.withdrawDocument(doc.id);
    if (kind === 'restore') await Admin.restoreDocument(doc.id);
    if (kind === 'erase') await Admin.deleteDocument(doc);
    $('askDialog').close();
    say({ withdraw: 'Documento retirado: ', restore: 'Documento reposto: ', erase: 'Documento eliminado: ' }[kind] + doc.title + '.');
  } catch (e) {
    console.error(e);
    $('askDialog').close();
    say(explain(e), 'bad');
  } finally {
    $('askConfirm').disabled = false;
  }
  try { await refresh(); } catch (e) { console.error(e); }
}

async function confirmAsk() {
  if (pending.request) return confirmRequest(pending.kind, pending.request);
  if (pending.doc) return confirmDoc(pending.kind, pending.doc);
  const { kind, reader } = pending;
  let until = null;
  if (kind === 'renew') {
    if (!$('askDate').value) { $('askMsg').textContent = 'Escolha uma data.'; return; }
    until = endOfDay($('askDate').value);
    if (until <= new Date()) { $('askMsg').textContent = 'A data tem de ser no futuro.'; return; }
  }
  $('askConfirm').disabled = true;
  try {
    if (kind === 'renew') await Admin.setValidUntil(reader.id, until.toISOString());
    if (kind === 'cancel') await Admin.setValidUntil(reader.id, new Date(Date.now() - 60000).toISOString());
    if (kind === 'delete') await Admin.remove(reader.id);
    $('askDialog').close();
    say({ renew: 'Código renovado: ', cancel: 'Código anulado: ', delete: 'Eliminado: ' }[kind] + reader.label + '.');
  } catch (e) {
    console.error(e);
    $('askDialog').close();
    say(explain(e), 'bad');
  } finally {
    $('askConfirm').disabled = false;
  }
  try { await refresh(); } catch (e) { console.error(e); }
}

async function confirmRequest(kind, request) {
  const reason = $('askNote').value.trim();
  if (kind === 'refuse' && !reason) { $('askMsg').textContent = 'Escreva o motivo da recusa.'; return; }
  $('askConfirm').disabled = true;
  try {
    if (kind === 'authorize') await Admin.decide(request.id, true, '');
    if (kind === 'refuse') await Admin.decide(request.id, false, reason);
    if (kind === 'unauthorize') await Admin.cancelRequest(request.id);
    $('askDialog').close();
    say({ authorize: 'Pedido autorizado: ', refuse: 'Pedido recusado: ', unauthorize: 'Autorização cancelada: ' }[kind] + request.title + ' (' + request.requested_by + ').');
  } catch (e) {
    console.error(e);
    $('askDialog').close();
    say(explain(e), 'bad');
  } finally {
    $('askConfirm').disabled = false;
  }
  try { await refresh(); } catch (e) { console.error(e); }
}

// the new codes, shown once
let created = [];

function linkFor(code) {
  return new URL('estrategia.html?c=' + encodeURIComponent(code), location.href).href;
}

async function createCodes(event) {
  event.preventDefault();
  const howMany = Number($('newHowMany').value);
  const until = $('newUntil').value ? endOfDay($('newUntil').value) : null;
  if (!Number.isInteger(howMany) || howMany < 1 || howMany > 100) { say('Pode criar entre 1 e 100 códigos de cada vez.', 'bad'); return; }
  if (!until || until <= new Date()) { say('A data tem de ser no futuro.', 'bad'); return; }

  $('newSubmit').disabled = true;
  try {
    created = await Admin.create(howMany, $('newRole').value, until.toISOString());
    const body = $('createdBody');
    body.replaceChildren();
    for (const row of created) {
      const tr = document.createElement('tr');
      tr.append(cell(row.label, 'strong'), cell(row.code, 'mono'), cell(linkFor(row.code), 'mono'));
      body.append(tr);
    }
    $('createdBox').hidden = false;
    $('copyMsg').textContent = '';
    say(created.length + (created.length === 1 ? ' código criado.' : ' códigos criados.') + ' Copie-os antes de sair desta página.');
    $('createdBox').scrollIntoView({ block: 'nearest' });
  } catch (e) {
    console.error(e);
    say(explain(e), 'bad');
  } finally {
    $('newSubmit').disabled = false;
  }
  try { await refresh(); } catch (e) { console.error(e); }
}

// one line per code, with tabs: pastes into three columns of a spreadsheet
async function copyCreated() {
  const text = created.map((row) => [row.label, row.code, linkFor(row.code)].join('\t')).join('\n');
  try {
    await navigator.clipboard.writeText(text);
    $('copyMsg').textContent = 'Copiado. Cole no Excel (etiqueta, código, link).';
  } catch (e) {
    $('copyMsg').textContent = 'Não foi possível copiar. Selecione a tabela e copie à mão.';
  }
}

function hideCreated() {
  created = [];
  $('createdBody').replaceChildren();
  $('createdBox').hidden = true;
}

// the code entry shown to someone without access to this page
function startGate(area) {
  const form = document.getElementById('gateForm');
  const msg = document.getElementById('gateMsg');
  const btn = document.getElementById('gateBtn');
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const code = document.getElementById('gateCode').value.trim();
    if (!code) return;
    btn.disabled = true;
    msg.textContent = 'A verificar o código…';
    try {
      const answer = await area.enter(code);
      if (answer === 'ok') {
        location.reload();
        return;
      }
      msg.textContent = answer === 'role'
        ? 'Este código é válido, mas não dá acesso a esta área.'
        : 'Este código não existe ou já passou do prazo.';
    } catch (e) {
      console.error(e);
      // a stale session would fail every time, so start clean on the next try
      try { await db.auth.signOut({ scope: 'local' }); } catch (err) {}
      msg.textContent = 'Não foi possível entrar. Tente de novo daqui a pouco.';
    }
    btn.disabled = false;
  });
  document.getElementById('gateCode').focus();

  // a session that tried to come in here without access is closed: going back
  // to the reading page asks for the code again
  if (area.refused) {
    db.auth.signOut({ scope: 'local' }).catch(() => {});
    try {
      Object.keys(localStorage).filter((k) => k.startsWith('eval_sub_')).forEach((k) => localStorage.removeItem(k));
      for (const store of [sessionStorage, localStorage]) {
        store.removeItem('gestor_active');
        store.removeItem('vfx_auth_session');
        store.removeItem('portaldocs_current_user');
      }
    } catch (e) {}
  }
}

window.addEventListener('DOMContentLoaded', async () => {
  // only someone the database recognises as an admin gets in
  let allowed = false;
  try {
    allowed = await Admin.start();
  } catch (e) {
    console.error(e);
  }
  if (!allowed) {
    document.documentElement.classList.add('denied');
    document.documentElement.classList.remove('gate');
    startGate(Admin);
    return;
  }

  $('whoLabel').textContent = Admin.me.label;
  $('newUntil').min = dateValue(new Date());
  drawRequests();
  drawDocs();
  drawReaders();
  drawLog();

  $('createForm').addEventListener('submit', createCodes);
  $('copyBtn').addEventListener('click', copyCreated);
  $('hideBtn').addEventListener('click', hideCreated);
  $('askConfirm').addEventListener('click', confirmAsk);
  $('askCancel').addEventListener('click', () => $('askDialog').close());
  $('logForm').addEventListener('submit', filterLog);
  $('logClear').addEventListener('click', clearLogFilter);
  $('logNewer').addEventListener('click', () => showLog(Admin.logPage - 1));
  $('logOlder').addEventListener('click', () => showLog(Admin.logPage + 1));
  $('leaveBtn').addEventListener('click', () => Admin.leave());
  $('reloadBtn').addEventListener('click', async () => {
    try { await refresh(); say('Lista atualizada.'); } catch (e) { console.error(e); say(explain(e), 'bad'); }
  });

  // the dashboard page reads this to light the symbol of the area the person came from
  try { sessionStorage.setItem('active_area', 'admin'); } catch (e) { }
  document.documentElement.classList.remove('gate');
});

// coming back with the browser's "back" button can show this page as it was left.
// load it again, so it asks the database who this is
window.addEventListener('pageshow', (event) => {
  if (event.persisted) location.reload();
});
