// painel.js: the data side of estrategia.html (the strategic dashboard).
//
// the numbers of the dashboard are not written in the page. they are in the
// database, and this file asks for them once the session has a valid
// access code.
//
// what it reads:
//   readers         who this session is (label and role)
//   dashboard_data  the values, in the row named 'idd'
//   suggestions     how many are waiting, for the number next to "Sugestões"
// who may read is decided by the database rules (02_access, 09_dashboard_data
// and 16_suggestions), not here: without a valid code the answers are empty.
//
// needs vendor/supabase.js and js/config.js loaded first.

const db = supabase.createClient(SUPABASE_URL, SUPABASE_KEY);

const Painel = {
  reader: null,

  // who is this? null = no session, or the code has expired
  async start() {
    const { data: { session } } = await db.auth.getSession();
    if (!session) return null;
    const { data: id } = await db.rpc('current_reader_id');
    if (!id) return null;
    // code_hash is not readable, so the columns have to be named
    const { data } = await db.from('readers').select('id,label,role,valid_until').eq('id', id).single();
    this.reader = data || null;
    return this.reader;
  },

  // the values, as stored by 10_dashboard_values.
  // null = nothing stored yet, or this session may not read it
  async data() {
    const { data, error } = await db.from('dashboard_data').select('data').eq('key', 'idd').maybeSingle();
    if (error) throw error;
    return data ? data.data : null;
  },

  // how many suggestions are waiting for an answer, all readers together.
  // only managers and admins get the real number: the database shows a
  // reader their own suggestions and nothing else. null = could not be read
  async pendingSuggestions() {
    const { data, error } = await db.from('suggestions').select('id').eq('status', 'pending');
    return error || !data ? null : data.length;
  },

  // closes the session in this browser and goes back to the reading page
  async leave() {
    try { await db.auth.signOut({ scope: 'local' }); } catch (e) {}
    try {
      Object.keys(localStorage).filter((k) => k.startsWith('eval_sub_')).forEach((k) => localStorage.removeItem(k));
      for (const store of [sessionStorage, localStorage]) {
        store.removeItem('gestor_active');
        store.removeItem('vfx_auth_session');
        store.removeItem('portaldocs_current_user');
      }
    } catch (e) {}
    location.href = 'index.html';
  }
};
