/* ============================================================
   LearnLog — config.js   v1.4.0
   THE ONLY FILE YOU NEED TO EDIT TO DEPLOY.
   Paste your Supabase project URL and anon (public) key below.
   Get them from: Supabase dashboard -> Project Settings -> API
   ============================================================ */

export const CONFIG = {
  // e.g. "https://abcdefgh.supabase.co"
  SUPABASE_URL: "https://btyhbakvasbhgoqkxsbt.supabase.co",

  // The "anon public" key. Safe to ship in a client: Row-Level
  // Security restricts what it can do (authenticated users may only
  // read/insert THEIR OWN rows; see LEARNLOG_SQL.sql).
  SUPABASE_ANON_KEY: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImJ0eWhiYWt2YXNiaGdvcWt4c2J0Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODYwODgxMDYsImV4cCI6MjEwMTY2NDEwNn0.nAOQMrvI_AJHOJpEQNNq-IanAr41RchmH_NKkV-GAHM",

  // Table that receives events.
  TABLE: "events",

  // Auth: Supabase GoTrue REST endpoints (email + password).
  // Cross-device identity: the same login on any browser/device
  // resolves to the same participant id (the Supabase user id).
  AUTH: {
    SIGNUP_PATH: "/auth/v1/signup",
    TOKEN_PATH:  "/auth/v1/token?grant_type=password",
    USER_PATH:   "/auth/v1/user",
    REFRESH_PATH:"/auth/v1/token?grant_type=refresh_token",
    LOGOUT_PATH: "/auth/v1/logout",
  },

  // How often (ms) the worker flushes the local buffer to the backend.
  FLUSH_INTERVAL_MS: 15000,

  // Max events per network batch.
  BATCH_SIZE: 50,

  // Consent text version (bump when you change the consent wording).
  // 3.0: attachment wording now covers binary files (images, PDFs, archives,
  // Office documents). Text is PII-scrubbed before storage; binaries CANNOT
  // be, so this is a materially different ask and needs a fresh version.
  CONSENT_VERSION: "3.0",

  // Attachment capture -------------------------------------------------
  // Binary attachments are stored in Supabase STORAGE, not in the events
  // table. The event row carries only a path and a hash. Base64 in the
  // payload would inflate by a third, would make the non-turn fingerprint
  // md5() a whole file on every insert, and would put megabyte rows inside
  // the table turns_complete full-scans.
  ATTACHMENTS: {
    // Master switch. When false the extension behaves exactly as v1.1.0:
    // metadata only, no storage bucket needed.
    ENABLED: true,

    // Supabase Storage bucket. Created by LEARNLOG_SQL.sql.
    BUCKET: "attachments",

    // Largest single file whose bytes are stored. Anything bigger is
    // recorded as metadata with reason = "too_large" — never silently
    // dropped. 25 MB covers slide decks and scanned PDFs; raising it is a
    // storage-budget decision, so measure before changing.
    MAX_BYTES: 25 * 1024 * 1024,

    // Extensions whose CONTENT is stored. Anything not listed contributes
    // metadata only. An allowlist rather than a blocklist: an unknown file
    // type is a research question, not something to hoover up by default.
    ALLOW_EXT: [
      // images
      "png","jpg","jpeg","gif","webp","bmp","svg","heic","heif","tif","tiff",
      // documents
      "pdf","doc","docx","odt","rtf","ppt","pptx","odp","xls","xlsx","ods","csv","tsv",
      // text / code / markup
      "txt","md","markdown","json","xml","yaml","yml","html","htm","css","js","jsx",
      "ts","tsx","py","c","h","cpp","hpp","cc","java","kt","rs","go","rb","php",
      "sh","bash","zsh","sql","ini","cfg","conf","toml","log","tex","r","m","swift",
      "dts","overlay","kconfig","ipynb",
      // archives
      "zip","tar","gz","tgz","bz2","7z","rar",
    ],

    // MIME prefixes accepted even when the filename has no useful extension
    // (pasted screenshots arrive as image/png with a generated name).
    ALLOW_MIME_PREFIX: ["image/", "application/pdf", "text/"],

    // Upload retries before the attachment is recorded metadata-only with
    // an upload_error. Bytes are never allowed to block the event queue.
    UPLOAD_RETRIES: 3,
  },

  // FALLBACK cohort only. Since v1.4.0 the participant enters their study id
  // at sign-in and it is validated against public.studies; that value is what
  // filters their topics and contexts and is stamped on every event. This
  // constant is used only if no cohort has been set — e.g. a legacy install
  // that has not signed in again.
  STUDY_ID: "pilot-2026",

  // Stamped on every row. Essential over a multi-month deployment: when a
  // parser breaks after a site redesign you need to know which client
  // version produced which rows.
  CLIENT_VERSION: "1.4.0",

  // Learning context ---------------------------------------------------
  // Asked immediately after the topic, on the same per-chat prompt, and
  // stamped on every row for that conversation as `events.context`.
  //
  // SINCE v1.3.0 THE LIVE LIST IS SERVER-SIDE, in public.contexts — edit it
  // in the Supabase dashboard (section B2b of LEARNLOG_SQL.sql) and clients
  // pick it up on their next prompt, with no rebuild.
  //
  // The list below is only a SEED: it is used on a fresh install before any
  // fetch has succeeded, so a first run on a flaky connection still has a
  // usable picker. Keep it in step with the database.
  //
  // `id` is what lands in events.context and must be stable forever;
  // changing or reusing one silently splits or merges categories.
  // `label` is display-only and may be reworded freely.
  CONTEXTS: [
    { id: "tutorial",   label: "Tutorial" },
    { id: "self_study", label: "Self study" },
    { id: "lab",        label: "Lab" },
    { id: "lecture",    label: "Understanding a lecture" },
  ],

  // Require a context before a chat can be logged. If set to false the
  // participant may confirm with the topic alone and `context` is null.
  REQUIRE_CONTEXT: true,

  // When false, participants can only choose from the admin's preset
  // topics — the "+ Create new topic…" option disappears from the prompt
  // and the options page. Set false for a controlled cohort where the
  // topic set must match the syllabus exactly.
  ALLOW_CUSTOM_TOPICS: true,

  // Completeness tuning ------------------------------------------------
  // A streamed AI turn is only sealed verified=true when a terminal
  // signal was seen. If a turn is captured by DOM only, it stays
  // verified=false and is flagged in the completeness audit.
  DOM_SETTLE_MAX_MS: 6000,   // hard cap for adaptive DOM settle
  DOM_SETTLE_QUIET_MS: 900,  // consider DOM "settled" after this quiet period
};

// True when a real Supabase project URL + anon key are present.
export function isConfigured() {
  return (
    CONFIG.SUPABASE_URL &&
    !CONFIG.SUPABASE_URL.includes("YOUR_PROJECT") &&
    CONFIG.SUPABASE_ANON_KEY &&
    !CONFIG.SUPABASE_ANON_KEY.includes("YOUR_ANON")
  );
}
