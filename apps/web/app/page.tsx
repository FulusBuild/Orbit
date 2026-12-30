"use client";

import Link from "next/link";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { authClient } from "./lib/auth-client";

type Section = "Home" | "Memories" | "Import" | "Settings";
type MemoryStatus = "candidate" | "confirmed" | "rejected";
type ImportStatus = "uploaded" | "processing" | "ready_for_review" | "partially_completed" | "failed";
type AiDisclosure = {
  enabled: boolean;
  providerName: string | null;
  privacyUrl: string | null;
  dataTermsUrl: string | null;
};
type Memory = {
  id: string;
  content: string;
  category: string;
  origin: string;
  status: MemoryStatus;
  confidence: number | null;
  created_at: string;
  updated_at: string;
};

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000";
const CATEGORIES = ["Personal", "Preferences", "Goals", "Knowledge", "Decisions", "Projects", "Relationships"];

export default function HomePage() {
  const sessionState = authClient.useSession();
  const user = sessionState.data?.user;
  const [section, setSection] = useState<Section>("Home");
  const [query, setQuery] = useState("");
  const [memories, setMemories] = useState<Memory[]>([]);
  const [loadingMemories, setLoadingMemories] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [notice, setNotice] = useState("");
  const [draft, setDraft] = useState("");
  const [category, setCategory] = useState("Personal");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingContent, setEditingContent] = useState("");
  const [saving, setSaving] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [aiDisclosure, setAiDisclosure] = useState<AiDisclosure>({
    enabled: false,
    providerName: null,
    privacyUrl: null,
    dataTermsUrl: null,
  });
  const [importTitle, setImportTitle] = useState("");
  const [importText, setImportText] = useState("");
  const [aiConsent, setAiConsent] = useState(false);
  const [importSaving, setImportSaving] = useState(false);
  const [activeImportId, setActiveImportId] = useState<string | null>(null);
  const [importStatus, setImportStatus] = useState<ImportStatus | null>(null);
  const [importStatusMessage, setImportStatusMessage] = useState("");

  useEffect(() => {
    const loadPublicConfig = async () => {
      try {
        const response = await fetch(API_URL + "/v1/public-config", { cache: "no-store" });
        if (!response.ok) return;
        const config = await response.json() as { aiProcessing?: AiDisclosure };
        if (config.aiProcessing) setAiDisclosure(config.aiProcessing);
      } catch {
        setAiDisclosure({ enabled: false, providerName: null, privacyUrl: null, dataTermsUrl: null });
      }
    };
    void loadPublicConfig();
  }, []);

  useEffect(() => {
    if (!user?.id) {
      setMemories([]);
      return;
    }
    const controller = new AbortController();
    const load = async () => {
      setLoadingMemories(true);
      setLoadError("");
      try {
        const params = new URLSearchParams();
        if (query.trim()) params.set("q", query.trim());
        const response = await fetch(`${API_URL}/v1/memories?${params.toString()}`, {
          credentials: "include",
          cache: "no-store",
          signal: controller.signal,
        });
        if (!response.ok) throw new Error(response.status === 401 ? "Your session has expired. Please sign in again." : "We couldn't load your memories.");
        const result = (await response.json()) as { memories: Memory[] };
        setMemories(result.memories);
      } catch (error) {
        if (error instanceof Error && error.name !== "AbortError") setLoadError(error.message);
      } finally {
        if (!controller.signal.aborted) setLoadingMemories(false);
      }
    };
    void load();
    return () => controller.abort();
  }, [user?.id, query, refreshKey]);

  useEffect(() => {
    if (!user?.id || !activeImportId) return;

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const poll = async () => {
      try {
        const response = await fetch(API_URL + "/v1/imports/" + activeImportId, {
          credentials: "include",
          cache: "no-store",
        });
        if (!response.ok) throw new Error("We couldn't check the import status.");
        const result = await response.json() as {
          import: { status: ImportStatus; message: string | null };
        };
        if (cancelled) return;

        setImportStatus(result.import.status);
        setImportStatusMessage(result.import.message ?? "");
        if (result.import.status === "ready_for_review") {
          setRefreshKey((value) => value + 1);
          setNotice("Your information is organised. Review the suggestions before saving them.");
          return;
        }
        if (result.import.status === "failed") {
          setNotice(result.import.message ?? "ORBIT couldn't finish this import.");
          return;
        }
        timer = setTimeout(() => void poll(), 3_000);
      } catch (error) {
        if (!cancelled) {
          setImportStatusMessage(error instanceof Error ? error.message : "Import status is unavailable.");
          timer = setTimeout(() => void poll(), 5_000);
        }
      }
    };

    void poll();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [user?.id, activeImportId]);

  const savedCount = useMemo(() => memories.filter((item) => item.status === "confirmed").length, [memories]);
  const reviewCount = useMemo(() => memories.filter((item) => item.status === "candidate").length, [memories]);

  async function createMemory(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft.trim()) return;
    setSaving(true);
    setNotice("");
    try {
      const response = await fetch(`${API_URL}/v1/memories`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: draft, category }),
      });
      const result = await response.json() as { error?: string };
      if (!response.ok) throw new Error(result.error ?? "We couldn't save that memory.");
      setDraft("");
      setCategory("Personal");
      setNotice("Your memory has been saved.");
      setSection("Memories");
      setRefreshKey((value) => value + 1);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "We couldn't save that memory.");
    } finally {
      setSaving(false);
    }
  }

  async function submitTextImport(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!importText.trim() || !aiConsent || !aiDisclosure.enabled) return;
    setImportSaving(true);
    setNotice("");
    setImportStatusMessage("");
    setImportStatus(null);
    setActiveImportId(null);

    try {
      const response = await fetch(API_URL + "/v1/imports/text", {
        method: "POST",
        credentials: "include",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": crypto.randomUUID(),
        },
        body: JSON.stringify({
          title: importTitle.trim() || undefined,
          text: importText,
          confirmAiProcessing: true,
        }),
      });
      const result = await response.json() as {
        error?: string;
        import?: { id: string; status: ImportStatus };
        message?: string;
      };
      if (!response.ok) throw new Error(result.error ?? "We couldn't import this text.");
      if (!result.import) throw new Error("The import was accepted but no status was returned.");

      setActiveImportId(result.import.id);
      setImportStatus(result.import.status);
      setImportText("");
      setImportTitle("");
      setAiConsent(false);
      setNotice(result.message ?? "Your text was received.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "We couldn't import this text.");
    } finally {
      setImportSaving(false);
    }
  }

  async function updateMemory(id: string, changes: Partial<Pick<Memory, "content" | "status">>) {
    setNotice("");
    try {
      const response = await fetch(`${API_URL}/v1/memories/${id}`, {
        method: "PATCH",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(changes),
      });
      const result = await response.json() as { error?: string };
      if (!response.ok) throw new Error(result.error ?? "We couldn't update that memory.");
      setEditingId(null);
      setNotice("Your changes have been saved.");
      setRefreshKey((value) => value + 1);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "We couldn't update that memory.");
    }
  }

  async function removeMemory(id: string) {
    if (!window.confirm("Delete this memory? It will no longer appear in your saved information.")) return;
    setNotice("");
    try {
      const response = await fetch(`${API_URL}/v1/memories/${id}`, {
        method: "DELETE",
        credentials: "include",
      });
      if (!response.ok) {
        const result = await response.json() as { error?: string };
        throw new Error(result.error ?? "We couldn't delete that memory.");
      }
      setNotice("Memory deleted.");
      setRefreshKey((value) => value + 1);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "We couldn't delete that memory.");
    }
  }

  if (sessionState.isPending) {
    return <main className="loading-screen"><span className="brand-mark">O</span><p>Opening your ORBIT...</p></main>;
  }

  if (!user) {
    return (
      <main className="public-home">
        <a className="brand public-brand" href="/"><span className="brand-mark">O</span>ORBIT</a>
        <div className="public-copy">
          <p className="eyebrow">A PLACE FOR WHAT MATTERS</p>
          <h1>Your digital life.<br/><em>Your context. Your control.</em></h1>
          <p className="intro">Keep important information from your digital life in one place. Find it when you need it. Take it wherever you go.</p>
          <div className="public-actions"><Link className="primary-button" href="/login">Get started</Link><span>Already have an account? <Link href="/login">Sign in</Link></span></div>
        </div>
        <div className="public-bottom"><span>Private by design.</span><span>Built for continuity and control.</span></div>
      </main>
    );
  }

  return (
    <main className="shell">
      <aside className="sidebar">
        <a className="brand" href="#" onClick={(event) => { event.preventDefault(); setSection("Home"); }}><span className="brand-mark">O</span><span>ORBIT</span></a>
        <p className="side-label">YOUR SPACE</p>
        <nav aria-label="Main navigation">
          {(["Home", "Memories", "Import", "Settings"] as Section[]).map((item) => (
            <button key={item} className={section === item ? "nav-item active" : "nav-item"} onClick={() => setSection(item)}>
              <span className="nav-dot" aria-hidden="true"/>{item}
            </button>
          ))}
        </nav>
        <div className="sidebar-note"><span className="privacy-dot"/>Your information belongs to you.</div>
      </aside>

      <section className="content">
        <header className="topbar">
          <span className="breadcrumb">Your space <span>/</span> {section}</span>
          <button className="account-chip" onClick={() => setSection("Settings")} title="Account settings">
            <span className="avatar">{(user.name || user.email).slice(0, 1).toUpperCase()}</span>
            <span>{user.name || user.email}</span>
          </button>
        </header>

        {notice && <div className="notice" role="status">{notice}<button onClick={() => setNotice("")} aria-label="Dismiss message">×</button></div>}
        {loadError && <div className="notice error" role="alert">{loadError}</div>}

        {section === "Home" && <>
          <div className="welcome">
            <p className="eyebrow">A PLACE FOR WHAT MATTERS</p>
            <h1>Your digital life.<br/><em>Your context. Your control.</em></h1>
            <p className="intro">Keep the important things from your digital life in one place. Find them when you need them. Take them wherever you go.</p>
          </div>
          <label className="search-wrap"><span aria-hidden="true">⌕</span><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search your information..." aria-label="Search your information"/></label>
          <div className="stats-row"><div><strong>{savedCount}</strong><span>Saved memories</span></div><div><strong>{reviewCount}</strong><span>To review</span></div></div>
          <div className="section-heading"><div><p className="eyebrow">YOUR SPACE</p><h2>Bring in what matters</h2></div><button className="text-button" onClick={() => setSection("Memories")}>View memories ↗</button></div>
          <div className="action-grid">
            <button className="action-card" onClick={() => setSection("Import")}><span className="action-icon">↥</span><strong>Upload a file</strong><small>Bring in a document or conversation export.</small><b>↗</b></button>
            <button className="action-card" onClick={() => setSection("Import")}><span className="action-icon">✎</span><strong>Paste something</strong><small>Add text you want ORBIT to organise.</small><b>↗</b></button>
            <button className="action-card" onClick={() => setSection("Import")}><span className="action-icon">＋</span><strong>Create a memory</strong><small>Save something important in your own words.</small><b>↗</b></button>
          </div>
          <div className="section-heading recent-heading"><div><p className="eyebrow">RECENTLY SAVED</p><h2>Your memories</h2></div></div>
          {loadingMemories ? <p className="empty-state">Loading your memories...</p> : memories.length > 0 ? <MemoryList memories={memories.slice(0, 3)} onEdit={(memory) => { setEditingId(memory.id); setEditingContent(memory.content); setSection("Memories"); }} onUpdate={updateMemory} onDelete={removeMemory}/> : <p className="empty-state">Your space is ready. Add a thought, document or conversation to begin.</p>}
        </>}

        {section === "Memories" && <>
          <div className="page-intro"><p className="eyebrow">YOUR INFORMATION</p><h1>Memories</h1><p className="intro">The details, ideas and decisions you choose to keep.</p></div>
          <label className="search-wrap"><span aria-hidden="true">⌕</span><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search memories..." aria-label="Search memories"/></label>
          <div className="memory-toolbar"><span>{memories.length} {memories.length === 1 ? "memory" : "memories"}</span><button className="text-button" onClick={() => setSection("Import")}>＋ Add memory</button></div>
          {loadingMemories ? <p className="empty-state">Loading your memories...</p> : memories.length > 0 ? <MemoryList memories={memories} onEdit={(memory) => { setEditingId(memory.id); setEditingContent(memory.content); }} onUpdate={updateMemory} onDelete={removeMemory} onCancelEdit={() => setEditingId(null)} editingId={editingId} editingContent={editingContent} setEditingContent={setEditingContent}/> : <p className="empty-state">Nothing here yet. Add your first memory or bring in some information.</p>}
        </>}

        {section === "Import" && <>
          <div className="page-intro"><p className="eyebrow">BRING IT TOGETHER</p><h1>Bring something in.</h1><p className="intro">Start with a thought, a passage or something you want to remember.</p></div>
          <div className="import-grid">
            <form className="panel" onSubmit={submitTextImport}>
              <div className="action-icon">✎</div><h2>Paste text</h2>
              <p>Bring in a passage or conversation. ORBIT will suggest useful memories for you to review.</p>
              <label className="field-label" htmlFor="import-title">Give it a name <span>(optional)</span></label>
              <input className="plain-input" id="import-title" value={importTitle} onChange={(event) => setImportTitle(event.target.value)} placeholder="For example, Planning notes" maxLength={160}/>
              <label className="field-label" htmlFor="import-text">Your text</label>
              <textarea id="import-text" value={importText} onChange={(event) => setImportText(event.target.value)} placeholder="Paste something you want ORBIT to organise..." rows={8} maxLength={24000} required/>
              <label className="consent-row">
                <input type="checkbox" checked={aiConsent} onChange={(event) => setAiConsent(event.target.checked)}/>
                <span>
                  I agree to send this text to <strong>{aiDisclosure.providerName ?? "ORBIT's external AI provider"}</strong> to suggest memories. ORBIT is not end-to-end encrypted.
                  {aiDisclosure.privacyUrl && <> Read the <a href={aiDisclosure.privacyUrl} target="_blank" rel="noreferrer">provider privacy policy</a>.</>}
                  {aiDisclosure.dataTermsUrl && <> Review its <a href={aiDisclosure.dataTermsUrl} target="_blank" rel="noreferrer">data-use and retention terms</a>.</>}
                  {" "}<a href="/privacy" target="_blank" rel="noreferrer">ORBIT privacy details</a>.
                </span>
              </label>
              {!aiDisclosure.enabled && <p className="inline-notice">Automatic organisation is not configured yet. You can still create memories manually.</p>}
              <button className="primary-button" disabled={importSaving || !aiDisclosure.enabled || !importText.trim() || !aiConsent}>{importSaving ? "Sending..." : "Organise this text"}</button>
              {importStatus && <div className="import-status" role="status"><strong>{importStatus === "ready_for_review" ? "Ready for review" : importStatus === "failed" ? "Import needs attention" : "Organising your information"}</strong><span>{importStatusMessage || (importStatus === "ready_for_review" ? "Your suggestions are ready in Memories." : "You can leave this screen while ORBIT works.")}</span></div>}
            </form>
            <form className="panel" onSubmit={createMemory}>
              <div className="action-icon">＋</div><h2>Create a memory</h2>
              <p>Save a useful detail directly, in your own words. You stay in control of what is kept.</p>
              <textarea value={draft} onChange={(event) => setDraft(event.target.value)} placeholder="Write something important to you..." rows={6} maxLength={10000} required/>
              <label className="field-label" htmlFor="memory-category">Category</label>
              <select id="memory-category" value={category} onChange={(event) => setCategory(event.target.value)}>{CATEGORIES.map((item) => <option key={item}>{item}</option>)}</select>
              <button className="primary-button" disabled={saving || !draft.trim()}>{saving ? "Saving..." : "Save memory"}</button>
            </form>
          </div>
          <div className="panel">
            <div className="action-icon">↥</div><h2>Document imports</h2>
            <p>Uploading PDF, DOCX, Markdown and conversation export files is the next import capability. Pasted text and manual memories are available now when the hosted AI service is configured.</p>
            <button className="primary-button" disabled>File upload · Coming next</button>
          </div>
        </>}

        {section === "Settings" && <>
          <div className="page-intro"><p className="eyebrow">YOUR ACCOUNT</p><h1>Settings</h1><p className="intro">Your account and information controls.</p></div>
          <div className="panel setting-card"><p className="eyebrow">SIGNED IN AS</p><h2>{user.name || user.email}</h2><p>{user.email}</p><span className={user.emailVerified ? "setting-status" : "setting-status pending"}>{user.emailVerified ? "Email verified" : "Email verification pending"}</span></div>
          <div className="panel setting-card"><h2>Your information stays yours.</h2><p>ORBIT is being built around control, privacy and portability. Export, source management and account deletion controls will be added before public release.</p><button className="secondary-button" onClick={() => void authClient.signOut()}>Sign out</button></div>
        </>}

        <footer><span>ORBIT</span><span>Your digital life. Your context. Your control.</span></footer>
      </section>
    </main>
  );
}

function MemoryList(props: {
  memories: Memory[];
  onEdit: (memory: Memory) => void;
  onUpdate: (id: string, changes: Partial<Pick<Memory, "content" | "status">>) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  onCancelEdit?: () => void;
  editingId?: string | null;
  editingContent?: string;
  setEditingContent?: (value: string) => void;
}) {
  if (props.memories.length === 0) return <div className="empty-state">No memories found.</div>;
  return (
    <div className="memory-list">
      {props.memories.map((memory) => (
        <article className="memory-row" key={memory.id}>
          <span className="memory-category">{memory.category}</span>
          <div className="memory-copy">
            {props.editingId === memory.id ? <>
              <textarea value={props.editingContent ?? memory.content} onChange={(event) => props.setEditingContent?.(event.target.value)} rows={3}/>
              <div className="memory-actions"><button onClick={() => void props.onUpdate(memory.id, { content: props.editingContent ?? memory.content })}>Save edit</button><button className="quiet-action" onClick={() => props.onCancelEdit?.()}>Cancel</button></div>
            </> : <>
              <p>{memory.content}</p>
              <small>{memory.origin === "user_written" ? "Written by you" : "Suggested from your information"} · {new Date(memory.created_at).toLocaleDateString()}</small>
            </>}
          </div>
          <div className="memory-side">
            <span className={`status-pill status-${memory.status}`}>{memory.status === "candidate" ? "To review" : memory.status === "confirmed" ? "Saved" : "Rejected"}</span>
            <div className="memory-actions">
              {memory.status !== "confirmed" && <button onClick={() => void props.onUpdate(memory.id, { status: "confirmed" })}>Confirm</button>}
              {memory.status !== "rejected" && <button className="quiet-action" onClick={() => void props.onUpdate(memory.id, { status: "rejected" })}>Reject</button>}
              {props.editingId !== memory.id && <button className="quiet-action" onClick={() => { props.onEdit(memory); }}>Edit</button>}
              <button className="quiet-action danger-action" onClick={() => void props.onDelete(memory.id)}>Delete</button>
            </div>
          </div>
        </article>
      ))}
    </div>
  );
}
