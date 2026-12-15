// ties index.html to supabase: entry by personal code, the document list,
// the pdf from private storage, reading notes and the evaluation.
// loaded after the page script, so it can replace some of its functions.

const db = supabase.createClient(SUPABASE_URL, SUPABASE_KEY);

const Portal = {
  reader: null,
  docs: [],
  pdfCache: {},
  savedNotes: {},
  loadedReviewFor: null,

  currentDoc() {
    const title = (currentDocumentTitle || '').trim().toLowerCase();
    return this.docs.find((d) => d.name.toLowerCase() === title) || null;
  },

  // only decides what the page shows. what a session can read is decided by the database
  isManager() {
    return !!this.reader && (this.reader.role === 'manager' || this.reader.role === 'admin');
  },

  isAdmin() {
    return !!this.reader && this.reader.role === 'admin';
  },

  // the page keys everything by e-mail. there is none, so one is made from the label
  userFromReader() {
    const slug = this.reader.label.toLowerCase().replace(/\s+/g, '-');
    return {
      id: this.reader.id,
      name: this.reader.label,
      email: slug + '@codigo.pessoal',
      role: this.isManager() ? 'Gestor' : 'Utilizador',
      department: 'Acesso por código pessoal'
    };
  },

  say(text) {
    const el = document.getElementById('codeEntryMsg');
    if (el) el.textContent = text || '';
  },

  async loadReader() {
    const { data: id } = await db.rpc('current_reader_id');
    if (!id) return false;
    // code_hash is not readable, so the columns have to be named
    const { data } = await db.from('readers').select('id,label,role,valid_until').eq('id', id).single();
    if (!data) return false;
    this.reader = data;
    return true;
  },

  async loadDocuments() {
    const { data, error } = await db.from('documents')
      .select('id,title,storage_path,page_count,created_at').order('created_at');
    if (error) console.error(error);
    this.docs = (data || []).map((d, i) => ({
      id: d.id,
      name: d.title,
      titulo: d.title,
      summary: d.page_count ? d.page_count + ' páginas. Leia, anote página a página e submeta a sua avaliação.' : 'Leia, anote página a página e submeta a sua avaliação.',
      category: 'Em consulta',
      ficheiroPdf: d.storage_path,
      ano: new Date(d.created_at).getFullYear(),
      entryNumber: i + 1
    }));
  },

  async start() {
    safeRemoveItem(AUDIT_STORAGE_KEY);
    const form = document.getElementById('codeEntryForm');
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const code = document.getElementById('accessCodeInput').value.trim();
      if (code) this.enter(code);
    });

    // the code is only checked when the person presses "Entrar": chat apps
    // open links on their own to build previews
    const code = new URLSearchParams(location.search).get('c');
    if (code) {
      document.getElementById('accessCodeInput').value = code;
      navigateTo('login');
      return;
    }
    try {
      const { data: { session } } = await db.auth.getSession();
      if (session && (await this.loadReader())) {
        await this.open(false);
        return;
      }
    } catch (e) {
      console.error(e);
    }
    navigateTo('login');
  },

  async enter(code) {
    const btn = document.getElementById('codeEntryBtn');
    btn.disabled = true;
    this.say('A verificar o código…');
    try {
      const { data: { session } } = await db.auth.getSession();
      if (!session) {
        const { error } = await db.auth.signInAnonymously();
        if (error) throw error;
      }
      const { data, error } = await db.rpc('redeem_code', { code });
      if (error) throw error;
      if (!data || !data.length) {
        this.say('Este código não existe ou já passou do prazo.');
        return;
      }
      if (!(await this.loadReader())) throw new Error('no reader');
      // keep the code out of the address bar and the history
      try { history.replaceState(null, '', location.pathname); } catch (e) {}
      this.say('');
      // admins start in the admin area and managers in the manager area. only right
      // after the code: coming back to this page later, with the session still open, stays here
      if (this.isAdmin()) {
        location.replace('admin.html');
        return;
      }
      if (this.isManager()) {
        location.replace('gestor.html');
        return;
      }
      await this.open(true);
    } catch (e) {
      console.error(e);
      // a stale session would fail every time, so start clean on the next try
      await db.auth.signOut({ scope: 'local' });
      this.say('Não foi possível entrar. Tente de novo daqui a pouco.');
    } finally {
      btn.disabled = false;
    }
  },

  async open(greet) {
    setAuthenticatedCollaborator(this.userFromReader(), greet);
    await this.loadDocuments();
    routeInitialView();
  },

  async leave() {
    try { await db.auth.signOut({ scope: 'local' }); } catch (e) {}
    try {
      Object.keys(localStorage).filter((k) => k.startsWith('eval_sub_')).forEach((k) => localStorage.removeItem(k));
      sessionStorage.removeItem('gestor_active');
    } catch (e) {}
    safeRemoveItem(AUTH_SESSION_KEY);
    location.href = location.pathname;
  },

  downloadPdf(doc) {
    if (!this.pdfCache[doc.id]) {
      this.pdfCache[doc.id] = db.storage.from('documents').download(doc.ficheiroPdf)
        .then(async ({ data, error }) => {
          if (error) throw error;
          db.from('access_log').insert({ reader_id: this.reader.id, document_id: doc.id, event: 'open' })
            .then(({ error }) => { if (error) console.error(error); });
          return new Uint8Array(await data.arrayBuffer());
        });
    }
    // pdf.js keeps the buffer it is given, so hand out a copy each time
    return this.pdfCache[doc.id].then((bytes) => bytes.slice());
  },

  noteFromComment(c, title) {
    const when = new Date(c.created_at);
    const stamp = when.toLocaleDateString('pt-PT') + ' ' + when.toLocaleTimeString('pt-PT', { hour: '2-digit', minute: '2-digit' });
    const tag = (c.body.match(/#[\wÀ-ÿ]+/) || ['#importante'])[0];
    return {
      id: c.id,
      text: c.body,
      page: c.page,
      date: stamp,
      timestamp: stamp,
      document: title,
      tag,
      criticality: tag === '#importante' ? 'Crítico' : 'Relevante',
      status: 'Em Análise',
      action: 'Guardada na base de dados',
      userEmail: currentUser.email,
      userName: currentUser.name
    };
  },

  // notes and evaluation already saved for this document, from any device
  async loadReview(title) {
    const doc = this.docs.find((d) => d.name === title);
    if (!doc || !currentUser) return;
    const [comments, rating] = await Promise.all([
      db.from('comments').select('id,page,body,created_at')
        .eq('document_id', doc.id).eq('reader_id', this.reader.id).order('created_at', { ascending: false }),
      db.from('ratings').select('score,clarity,key_section,updated_at')
        .eq('document_id', doc.id).eq('reader_id', this.reader.id).maybeSingle()
    ]);
    if (comments.error) console.error(comments.error);
    if (rating.error) console.error(rating.error);
    const rows = comments.data || [];
    const general = rows.find((c) => !c.page);

    const record = getOrCreateCollabRecord(currentUser);
    record.notes = rows.filter((c) => c.page).map((c) => this.noteFromComment(c, title));
    record.evaluations = [];
    if (rating.data) {
      record.evaluations.push({
        id: 'AV-' + doc.id.slice(0, 8),
        dataHora: new Date(rating.data.updated_at).toLocaleString('pt-PT'),
        document: title,
        classificacao: rating.data.score,
        clareza: rating.data.clarity || '',
        seccaoInteresse: rating.data.key_section || '',
        comentarios: general ? general.body : '',
        nome: currentUser.name,
        email: currentUser.email,
        department: currentUser.department
      });
    }
    if (!rating.data) {
      try { localStorage.removeItem('eval_sub_' + encodeURIComponent(title.trim().toLowerCase()) + '_' + currentUser.email); } catch (e) {}
    }
    sessionStore.notes = record.notes.slice();
    sessionStore.responses = [];
    this.loadedReviewFor = title;
    if (currentDocumentTitle !== title) return;
    renderNotesList();
    updateNotesBadgeUI();
    updateNoteWordCounters();
    syncEvaluationStateForDocument(title);
  },

  saveNote(note) {
    const doc = this.currentDoc();
    if (!doc) return;
    this.savedNotes[note.id] = db.from('comments')
      .insert({ document_id: doc.id, reader_id: this.reader.id, page: note.page, body: note.text })
      .select('id').single()
      .then(({ data, error }) => {
        if (error) throw error;
        return data.id;
      })
      .catch((e) => {
        console.error(e);
        showToast('A nota não ficou guardada na base de dados. Verifique a ligação e tente de novo.', 'danger');
        return null;
      });
  },

  async deleteNotes(ids) {
    for (const id of ids) {
      // a note written in this visit has a local id until the insert answers
      const commentId = id in this.savedNotes ? await this.savedNotes[id] : id;
      if (!commentId) continue;
      const { error } = await db.from('comments').delete().eq('id', commentId);
      if (error) {
        console.error(error);
        showToast('Não foi possível apagar a nota na base de dados.', 'danger');
      }
    }
  },

  async saveEvaluation(ev) {
    const doc = this.currentDoc();
    if (!doc) return;
    const who = { document_id: doc.id, reader_id: this.reader.id };
    const { error } = await db.from('ratings').upsert({
      ...who,
      score: ev.classificacao,
      clarity: ev.clareza,
      key_section: ev.seccaoInteresse,
      updated_at: new Date().toISOString()
    });
    // one general comment per reader: a new evaluation replaces the old text
    const cleared = await db.from('comments').delete()
      .eq('document_id', doc.id).eq('reader_id', this.reader.id).is('page', null).is('section_id', null);
    const added = ev.comentarios
      ? await db.from('comments').insert({ ...who, body: ev.comentarios })
      : { error: null };
    const failed = error || cleared.error || added.error;
    if (failed) {
      console.error(failed);
      showToast('A avaliação não ficou guardada na base de dados. Verifique a ligação e tente de novo.', 'danger');
    }
  }
};

// what the page used to get from livros-gestao.js
window.VfxLivrosGov = {
  getPublishedDocuments: () => Portal.docs,
  getCatalog: () => [],
  isReadingTimeExpired: () => !Portal.reader || new Date(Portal.reader.valid_until) <= new Date(),
  formatReadingTimeBadge() {
    const until = Portal.reader ? new Date(Portal.reader.valid_until) : null;
    if (!until || until <= new Date()) {
      return {
        text: 'Prazo expirado', fullLabel: 'Prazo de leitura expirado', isExpired: true,
        badgeClass: 'bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400 border border-slate-200 dark:border-slate-700'
      };
    }
    const label = 'Leitura até ' + until.toLocaleDateString('pt-PT') + ', ' + until.toLocaleTimeString('pt-PT', { hour: '2-digit', minute: '2-digit' });
    return {
      text: label, fullLabel: label, isExpired: false,
      badgeClass: 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800'
    };
  }
};

// the audit record lived in localStorage; here it only lasts while the page is open
let auditRecords = [];
getAuditCollaborators = () => auditRecords;
saveAuditCollaborators = (list) => { auditRecords = list; updateManagerBadge(); };
initAuditExcelFromDisk = async () => {};
// this used to wipe the notes list and the page on screen after every save
enforceZeroBrowserStorage = () => {};
syncDataWithAuditExcel = () => {};
syncNoteWithSharePointList = async () => {};
syncEvaluationWithSharePoint = async () => {};

fetchPdfBinary = function () {
  const doc = Portal.currentDoc();
  return doc ? Portal.downloadPdf(doc) : Promise.reject(new Error('no document'));
};

const openInReader = openDocumentInSecureReader;
openDocumentInSecureReader = function (docName, explicitPath) {
  openInReader(docName, explicitPath);
  if (currentUser) Portal.loadReview((docName || '').trim());
};

const keepNoteInPage = recordUserNote;
recordUserNote = function (note) {
  keepNoteInPage(note);
  Portal.saveNote(note);
};

const dropNotesInPage = removeNotesFromAuditExcel;
removeNotesFromAuditExcel = function (ids) {
  dropNotesInPage(ids);
  Portal.deleteNotes(ids || []);
};

const keepEvaluationInPage = recordUserEvaluation;
recordUserEvaluation = function (ev) {
  keepEvaluationInPage(ev);
  Portal.saveEvaluation(ev);
};

// show the label where the page would show an e-mail address
const refreshHeader = updateAuthHeaderUI;
updateAuthHeaderUI = function () {
  refreshHeader();
  if (!currentUser) return;
  for (const id of ['msFlyoutUserEmail', 'userDisplayEmail']) {
    const el = document.getElementById(id);
    if (el) el.textContent = 'Acesso por código pessoal';
  }
};

// coming back with the browser's "back" button can show this page as it was left,
// session and all. load it again, so it asks the database who this is
window.addEventListener('pageshow', (event) => {
  if (event.persisted) location.reload();
});
