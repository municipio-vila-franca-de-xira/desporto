// data for gestor.html: checks that the session belongs to a manager and
// reads what every reader did. the page only draws it. what a session can
// read is decided by the database rules, not by anything in this file.

const db = supabase.createClient(SUPABASE_URL, SUPABASE_KEY);

const Gestor = {
  me: null,
  refused: false,
  docs: [],
  readers: [],
  log: [],
  comments: [],
  ratings: [],
  loadedAt: null,

  roleNames: { reader: 'Leitor', manager: 'Gestor', admin: 'Admin' },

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
      this.all('documents', 'id,title,page_count,created_at', ['created_at']),
      this.all('readers', 'id,label,role,valid_until', ['label']),
      this.all('access_log', 'id,reader_id,document_id,event,created_at', ['id']),
      this.all('comments', 'id,reader_id,document_id,page,body,created_at', ['created_at', 'id']),
      this.all('ratings', 'reader_id,document_id,score,clarity,key_section,updated_at', ['document_id', 'reader_id'])
    ]);
    Object.assign(this, { docs, readers, log, comments, ratings, loadedAt: new Date() });
  },

  // one row per reader, in the shape the page's table and charts expect
  rows(title) {
    const doc = this.docs.find((d) => d.title === title);
    const docId = doc ? doc.id : null;
    const now = new Date();

    return this.readers.map((r) => {
      // coming in is not tied to a document; opening is
      const events = this.log
        .filter((e) => e.reader_id === r.id && (e.event === 'enter' || e.document_id === docId))
        .sort((a, b) => b.id - a.id);
      const mine = this.comments.filter((c) => c.reader_id === r.id && c.document_id === docId);
      const general = mine.find((c) => !c.page);
      const rating = this.ratings.find((x) => x.reader_id === r.id && x.document_id === docId);

      const notes = mine
        .filter((c) => c.page || !rating)
        .sort((a, b) => (a.page || 0) - (b.page || 0) || a.created_at.localeCompare(b.created_at))
        .map((c) => ({ page: c.page, text: c.body, timestamp: this.stamp(c.created_at) }));

      return {
        id: r.id,
        name: r.label,
        // the page uses this field as the row key; it is never shown
        email: r.label.toLowerCase().replace(/\s+/g, '-'),
        department: this.roleNames[r.role] || r.role,
        validUntil: this.stamp(r.valid_until),
        expired: new Date(r.valid_until) <= now,
        entries: events.filter((e) => e.event === 'enter').length,
        opens: events.filter((e) => e.event === 'open').length,
        firstAccess: events.length ? this.stamp(events[events.length - 1].created_at) : '',
        lastAccess: events.length ? this.stamp(events[0].created_at) : '',
        events: events.map((e) => ({ event: e.event, when: this.stamp(e.created_at) })),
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
