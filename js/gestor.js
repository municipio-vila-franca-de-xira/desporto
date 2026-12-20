// data for gestor.html: checks that the session belongs to a manager and
// reads what every reader did. the page only draws it. what a session can
// read is decided by the database rules, not by anything in this file.

const db = supabase.createClient(SUPABASE_URL, SUPABASE_KEY);

const Gestor = {
  me: null,
  refused: false,
  suggestions: [],
  statusNames: { pending: 'Pendente', review: 'Em Análise', done: 'Implementada', archived: 'Arquivada' },
  docs: [],
  requests: [],
  categories: ['Planeamento Geral', 'Financeiro & Orçamento', 'Eventos & Instalações',
    'Praticantes & Atletas', 'Treinadores & Quadros Técnicos', 'Saúde & Comunidade'],
  maxPdfBytes: 50 * 1024 * 1024,
  readers: [],
  log: [],
  comments: [],
  ratings: [],
  // every time a page stayed on somebody's screen
  pageViews: [],
  loadedAt: null,

  roleNames: { reader: 'Leitor', manager: 'Gestor', admin: 'Admin', deleted: 'Eliminado' },

  stamp(iso) {
    const when = new Date(iso);
    return when.toLocaleDateString('pt-PT') + ' ' + when.toLocaleTimeString('pt-PT', { hour: '2-digit', minute: '2-digit' });
  },

  // the api hands out at most 1000 rows per request
  async all(table, columns, orderBy) {
    const rows = [];
    for (let from = 0; ; from += 1000) {
      let query = db.from(table).select(columns);
      for (const column of orderBy) query = query.order(column);
      const { data, error } = await query.range(from, from + 999);
      if (error) throw error;
      rows.push(...data);
      if (data.length < 1000) return rows;
    }
  },

  // false = no session, code expired, or not a manager
  async start() {
    const { data: { session } } = await db.auth.getSession();
    if (!session) return false;
    const { data: allowed, error } = await db.rpc('is_manager');
    // a clear "no" from the database, not a failed connection
    if (!error && !allowed) this.refused = true;
    if (error || !allowed) return false;
    const { data: id } = await db.rpc('current_reader_id');
    const { data: me } = await db.from('readers').select('id,label,role,valid_until').eq('id', id).single();
    if (!me) return false;
    this.me = me;
    await this.load();
    return true;
  },

  async load() {
    // a code that expired since the page was opened reads nothing, without an error
    const { data: allowed, error } = await db.rpc('is_manager');
    if (error) throw error;
    if (!allowed) throw new Error('not a manager');

    const [docs, readers, log, comments, ratings] = await Promise.all([
      this.all('documents',
        'id,number,title,subtitle,category,year,storage_path,page_count,read_until,withdrawn_at,created_at', ['created_at']),
      this.all('readers', 'id,label,role,valid_until', ['label']),
      this.all('access_log', 'id,reader_id,former_reader,document_id,event,created_at', ['id']),
      this.all('comments', 'id,reader_id,former_reader,document_id,former_document,page,body,created_at', ['created_at', 'id']),
      this.all('ratings', 'id,reader_id,former_reader,document_id,former_document,score,clarity,key_section,updated_at', ['id'])
    ]);
    Object.assign(this, { docs, readers, log, comments, ratings, loadedAt: new Date() });
    await this.loadSuggestions();
    await this.loadRequests();
    await this.loadPageViews();
  },

  // a problem here leaves the progress at zero instead of stopping the rest of the page
  async loadPageViews() {
    try {
      this.pageViews = await this.all('page_views',
        'id,reader_id,former_reader,document_id,former_document,page,seen_at,last_seen_at', ['id']);
    } catch (e) {
      console.error(e);
      this.pageViews = [];
    }
  },

  // requests to add a document: a manager gets their own, an admin gets all.
  // a problem here leaves the list empty instead of stopping the rest of the page
  async loadRequests() {
    try {
      const { data, error } = await db.from('document_requests')
        .select('id,requested_by,title,note,status,decision_note,decided_by,decided_at,document_id,created_at')
        .order('created_at', { ascending: false }).range(0, 199);
      if (error) throw error;
      this.requests = data;
    } catch (e) {
      console.error(e);
      this.requests = [];
    }
  },

  isAdmin() {
    return !!this.me && this.me.role === 'admin';
  },

  // on the readers' page / taken off it and kept for the managers
  activeDocs() {
    return this.docs.filter((d) => !d.withdrawn_at);
  },

  withdrawnDocs() {
    return this.docs.filter((d) => d.withdrawn_at);
  },

  myRequests() {
    return this.requests.filter((q) => q.requested_by === this.me.label);
  },

  // the request still waiting for an admin, and the authorization not used yet
  waitingRequest() {
    return this.myRequests().find((q) => q.status === 'pending') || null;
  },

  authorization() {
    const allowed = this.myRequests().filter((q) => q.status === 'authorized');
    return allowed.length ? allowed[allowed.length - 1] : null;
  },

  // average of the evaluations of one document
  ratingStats(docId) {
    const scores = this.ratings.filter((g) => g.document_id === docId).map((g) => g.score);
    const average = scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : 0;
    return { count: scores.length, average };
  },

  async requestDocument(title, note) {
    const { error } = await db.rpc('request_document', { title, note: note || '' });
    if (error) throw error;
    await this.loadRequests();
  },

  async cancelRequest(id) {
    const { error } = await db.rpc('cancel_document_request', { target: id });
    if (error) throw error;
    await this.loadRequests();
  },

  // pages of a pdf chosen on this computer; null if it cannot be read.
  // the reader for pdf files is only fetched when a document is being added
  async pageCount(file) {
    try {
      if (typeof pdfjsLib === 'undefined') {
        await new Promise((resolve, reject) => {
          const tag = document.createElement('script');
          tag.src = 'vendor/pdfjs/pdf.min.js';
          tag.onload = resolve;
          tag.onerror = reject;
          document.head.appendChild(tag);
        });
        pdfjsLib.GlobalWorkerOptions.workerSrc = 'vendor/pdfjs/pdf.worker.min.js';
      }
      const pdf = await pdfjsLib.getDocument({ data: await file.arrayBuffer(), isEvalSupported: false }).promise;
      return pdf.numPages;
    } catch (e) {
      console.error(e);
      return null;
    }
  },

  // sends the pdf to the private bucket and then asks the database to add the
  // document. an admin adds freely; a manager spends one authorization, and
  // the database names the file and the title after it.
  // info: { file, title, subtitle, category, year, readUntil }
  async addDocument(info) {
    const file = info.file;
    if (!file || !/\.pdf$/i.test(file.name) || (file.type && file.type !== 'application/pdf')) {
      throw new Error('not a pdf');
    }
    if (file.size > this.maxPdfBytes) throw new Error('pdf too big');

    const request = this.isAdmin() ? null : this.authorization();
    if (!this.isAdmin() && !request) throw new Error('no authorization');
    const path = (request ? request.id : crypto.randomUUID()) + '.pdf';

    const pages = await this.pageCount(file);
    if (!pages) throw new Error('not a pdf');

    const sent = await db.storage.from('documents').upload(path, file, { contentType: 'application/pdf', upsert: false });
    // a manager trying again after a failed second step: the file is already there
    const already = sent.error && request && /exist|duplicate/i.test(sent.error.message || '');
    if (sent.error && !already) throw sent.error;

    const { error } = await db.rpc('add_document', {
      title: info.title,
      subtitle: info.subtitle || null,
      category: info.category || null,
      year: info.year || null,
      read_until: info.readUntil || null,
      storage_path: path,
      page_count: pages,
      request: request ? request.id : null
    });
    if (error) throw error;
    await this.load();
  },

  // off the readers' page; kept, with its notes and evaluations
  async withdrawDocument(id) {
    const { error } = await db.rpc('withdraw_document', { target: id });
    if (error) throw error;
    const doc = this.docs.find((d) => d.id === id);
    if (doc) doc.withdrawn_at = new Date().toISOString();
  },

  // every reader's suggestions, in the shape the page expects. a problem here
  // leaves the list empty instead of stopping the rest of the page
  async loadSuggestions() {
    let rows = [];
    try {
      rows = await this.all('suggestions',
        'id,number,reader_id,kind,body,status,manager_notes,hidden_by_reader,former_reader,created_at', ['number']);
    } catch (e) {
      console.error(e);
    }
    const roles = { reader: 'Leitor', manager: 'Gestor', admin: 'Admin' };
    this.suggestions = rows.reverse().map((row) => {
      const reader = this.readers.find((r) => r.id === row.reader_id);
      // a deleted reader's suggestions stay, signed "Eliminado 01"
      const name = reader ? reader.label : (row.former_reader || 'Eliminado');
      const digits = (name.match(/\d+$/) || [''])[0];
      return {
        id: row.id,
        number: row.number,
        type: row.kind,
        content: row.body,
        status: this.statusNames[row.status] || row.status,
        managerNotes: row.manager_notes,
        deletedByUser: row.hidden_by_reader,
        userName: name,
        userRole: reader ? (roles[reader.role] || reader.role) : 'Eliminado',
        userInitials: name.charAt(0).toUpperCase() + digits,
        timestamp: this.stamp(row.created_at),
        wordCount: row.body.trim().split(/\s+/).filter(Boolean).length
      };
    });
  },

  // status and answer are set together, by the database function for managers
  async answerSuggestion(id, statusName, notes) {
    const status = Object.keys(this.statusNames).find((key) => this.statusNames[key] === statusName);
    const { error } = await db.rpc('answer_suggestion', { target: id, new_status: status, notes });
    if (error) throw error;
    const item = this.suggestions.find((s) => s.id === id);
    if (item) Object.assign(item, { status: statusName, managerNotes: notes });
  },

  // the database only lets an admin delete
  async deleteSuggestion(id) {
    const { error } = await db.from('suggestions').delete().eq('id', id);
    if (error) throw error;
    this.suggestions = this.suggestions.filter((s) => s.id !== id);
  },

  // what a deleted reader did stays in the database with no reader_id, signed
  // "Eliminado 01". each signature becomes a row of its own, after the readers
  formerReaders() {
    const names = new Set();
    for (const list of [this.log, this.comments, this.ratings, this.pageViews]) {
      for (const row of list) if (!row.reader_id) names.add(row.former_reader || 'Eliminado');
    }
    return [...names].sort().map((label) => ({ id: null, label, role: 'deleted', valid_until: null }));
  },

  // pages in a row become one piece: [1, 2, 3, 7] is "Pág. 1 a 3" and "Pág. 7"
  pageRuns(pages) {
    const runs = [];
    for (const page of pages) {
      const last = runs[runs.length - 1];
      if (last && page === last[1] + 1) last[1] = page;
      else runs.push([page, page]);
    }
    return runs.map(([from, to]) => (from === to ? 'Pág. ' + from : 'Pág. ' + from + ' a ' + to));
  },

  // the reading of one document by everyone whose code still works: the
  // average of each person's progress (who has not started counts as 0) and
  // the highest page anybody reached
  progress(title) {
    const rows = this.rows(title).filter((r) => !r.deleted && !r.expired);
    const sum = rows.reduce((total, r) => total + r.progress, 0);
    return {
      readers: rows.length,
      started: rows.filter((r) => r.pagesRead.length).length,
      average: rows.length ? Math.round(sum / rows.length) : 0,
      maxPage: rows.reduce((max, r) => Math.max(max, r.maxPage), 0),
      totalPages: rows.length ? rows[0].totalPages : 0
    };
  },

  // what one person left on documents deleted since: notes, evaluation and
  // pages read, one piece per document, by its title. `own` picks that person's rows
  formerWork(own) {
    const gone = (row) => own(row) && !row.document_id && row.former_document;
    const byTitle = {};
    const piece = (title) => {
      if (!byTitle[title]) byTitle[title] = { title, notes: [], evaluation: null, pages: new Set(), seconds: 0 };
      return byTitle[title];
    };
    const general = {};
    for (const c of this.comments.filter(gone)) {
      if (c.page) piece(c.former_document).notes.push({ page: c.page, text: c.body, timestamp: this.stamp(c.created_at) });
      else general[c.former_document] = c;
    }
    for (const g of this.ratings.filter(gone)) {
      const comment = general[g.former_document];
      delete general[g.former_document];
      piece(g.former_document).evaluation = {
        classificacao: g.score,
        clareza: g.clarity || '',
        seccaoInteresse: g.key_section || '',
        comentarios: comment ? comment.body : '',
        dataHora: this.stamp(g.updated_at)
      };
    }
    // a general comment with no evaluation is shown as a note, as on a live document
    for (const c of Object.values(general)) {
      piece(c.former_document).notes.push({ page: null, text: c.body, timestamp: this.stamp(c.created_at) });
    }
    for (const v of this.pageViews.filter(gone)) {
      const work = piece(v.former_document);
      work.pages.add(v.page);
      work.seconds += (new Date(v.last_seen_at) - new Date(v.seen_at)) / 1000;
    }
    return Object.values(byTitle)
      .sort((a, b) => a.title.localeCompare(b.title))
      .map((work) => {
        const pages = [...work.pages].sort((a, b) => a - b);
        return {
          title: work.title,
          notes: work.notes.sort((a, b) => (a.page || 0) - (b.page || 0)),
          evaluation: work.evaluation,
          pagesRead: pages.length,
          pageRuns: this.pageRuns(pages),
          readMinutes: Math.round(work.seconds / 60)
        };
      });
  },

  // one row per reader, in the shape the page's table and charts expect
  rows(title) {
    const doc = this.docs.find((d) => d.title === title);
    const docId = doc ? doc.id : null;
    const now = new Date();

    return this.readers.concat(this.formerReaders()).map((r) => {
      const gone = r.role === 'deleted';
      const own = (row) => (gone
        ? !row.reader_id && (row.former_reader || 'Eliminado') === r.label
        : row.reader_id === r.id);
      // coming in is not tied to a document; opening is
      const events = this.log
        .filter((e) => own(e) && (e.event === 'enter' || e.document_id === docId))
        .sort((a, b) => b.id - a.id);
      // rows of a deleted document have no document_id: they are never this document's
      const here = (row) => docId !== null && row.document_id === docId;
      const mine = this.comments.filter((c) => own(c) && here(c));
      const general = mine.find((c) => !c.page);
      const rating = this.ratings.find((x) => own(x) && here(x));

      // progress is the share of the document's pages this person had on the
      // screen, not the highest page: jumping to the end is not reading it all
      const views = this.pageViews.filter((v) => own(v) && here(v));
      const pagesRead = [...new Set(views.map((v) => v.page))].sort((a, b) => a - b);
      const totalPages = (doc && doc.page_count) || 0;
      const readSeconds = views.reduce((total, v) => total + (new Date(v.last_seen_at) - new Date(v.seen_at)) / 1000, 0);

      const notes = mine
        .filter((c) => c.page || !rating)
        .sort((a, b) => (a.page || 0) - (b.page || 0) || a.created_at.localeCompare(b.created_at))
        .map((c) => ({ page: c.page, text: c.body, timestamp: this.stamp(c.created_at) }));

      return {
        id: gone ? 'former-' + r.label.toLowerCase().replace(/\s+/g, '-') : r.id,
        name: r.label,
        // the page uses this field as the row key; it is never shown
        email: r.label.toLowerCase().replace(/\s+/g, '-'),
        department: this.roleNames[r.role] || r.role,
        deleted: gone,
        validUntil: gone ? '' : this.stamp(r.valid_until),
        expired: gone || new Date(r.valid_until) <= now,
        entries: events.filter((e) => e.event === 'enter').length,
        opens: events.filter((e) => e.event === 'open').length,
        firstAccess: events.length ? this.stamp(events[events.length - 1].created_at) : '',
        lastAccess: events.length ? this.stamp(events[0].created_at) : '',
        events: events.map((e) => ({ event: e.event, when: this.stamp(e.created_at) })),
        pagesRead,
        pageRuns: this.pageRuns(pagesRead),
        maxPage: pagesRead.length ? pagesRead[pagesRead.length - 1] : 0,
        totalPages,
        progress: totalPages ? Math.min(100, Math.round((pagesRead.length / totalPages) * 100)) : 0,
        readMinutes: Math.round(readSeconds / 60),
        lastRead: views.length ? this.stamp(views[views.length - 1].last_seen_at) : '',
        formerDocs: this.formerWork(own),
        notes,
        evaluations: rating ? [{
          classificacao: rating.score,
          clareza: rating.clarity || '',
          seccaoInteresse: rating.key_section || '',
          comentarios: general ? general.body : '',
          dataHora: this.stamp(rating.updated_at)
        }] : []
      };
    });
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
    const { data: allowed } = await db.rpc('is_manager');
    return allowed ? 'ok' : 'role';
  },

  async leave() {
    try { await db.auth.signOut({ scope: 'local' }); } catch (e) {}
    try {
      Object.keys(localStorage).filter((k) => k.startsWith('eval_sub_')).forEach((k) => localStorage.removeItem(k));
      sessionStorage.removeItem('gestor_active');
      sessionStorage.removeItem('vfx_auth_session');
      localStorage.removeItem('vfx_auth_session');
    } catch (e) {}
    location.href = 'index.html';
  }
};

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

// coming back with the browser's "back" button can show this page as it was left.
// load it again, so it asks the database who this is
window.addEventListener('pageshow', (event) => {
  if (event.persisted) location.reload();
});
