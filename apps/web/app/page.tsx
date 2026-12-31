"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { authClient } from "../lib/auth-client";
import { userFacingError } from "../lib/error-message";
import { useOnlineStatus } from "../lib/use-online-status";
import { DEFAULT_MEMORY_CATEGORY, MEMORY_CATEGORIES, type MemoryCategory } from "@orbit/context/categories";

type Section = "Home" | "Memories" | "Import" | "Settings";
type MemoryStatus = "candidate" | "confirmed" | "rejected";
type ImportStatus = "uploaded" | "processing" | "ready_for_review" | "failed";
type ExportFormat = "markdown" | "json";
type ExportStatus = "queued" | "processing" | "completed" | "failed";
type ExportRecord = { id: string; format: ExportFormat; status: ExportStatus; message: string | null; createdAt: string; updatedAt: string };
type ImportRecord = { id: string; title: string; status: ImportStatus; sourceCount: number; createdAt: string; updatedAt: string | null; message: string | null };
type MemorySource = { sourceId: string; title: string; passageId: string; locator: unknown };
type SourcePreview = { title: string; text_excerpt: string; locator: unknown };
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
  last_verified_at: string | null;
  user_edited_at: string | null;
  created_at: string;
  updated_at: string;
  sources?: MemorySource[];
  similar_memories?: Array<{
    id: string;
    content: string;
    status: "candidate" | "confirmed";
    similarity: number;
  }>;
};
type MemoryConflict = {
  memory_a: string;
  memory_b: string;
  kind: "duplicate" | "conflict";
  memory_a_content: string;
  memory_a_status: MemoryStatus;
  memory_b_content: string;
  memory_b_status: MemoryStatus;
};

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000";
const CATEGORIES = MEMORY_CATEGORIES;

function importStatusLabel(status: ImportStatus): string {
  switch (status) {
    case "uploaded": return "Received";
    case "processing": return "Organising";
    case "ready_for_review": return "Ready for review";
    case "failed": return "Needs attention";
  }
}


function getPendingIdempotencyKey(keys: Map<string, string>, fingerprint: string): string {
  const existing = keys.get(fingerprint);
  if (existing) return existing;
  const key = crypto.randomUUID();
  keys.set(fingerprint, key);
  return key;
}

async function fileImportFingerprint(file: File): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  const hash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return JSON.stringify({ name: file.name, hash });
}

export default function HomePage() {
  const sessionState = authClient.useSession();
  const user = sessionState.data?.user;
  const isOnline = useOnlineStatus();
  const [section, setSection] = useState<Section>("Home");
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [memoryCategoryFilter, setMemoryCategoryFilter] = useState<MemoryCategory | "all">("all");
  const [memories, setMemories] = useState<Memory[]>([]);
  const [loadingMemories, setLoadingMemories] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [notice, setNotice] = useState("");
  const [draft, setDraft] = useState("");
  const [category, setCategory] = useState(DEFAULT_MEMORY_CATEGORY);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingContent, setEditingContent] = useState("");
  const [saving, setSaving] = useState(false);
  const [deleteAccountPassword, setDeleteAccountPassword] = useState("");
  const [deleteAccountBusy, setDeleteAccountBusy] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [exportRefreshKey, setExportRefreshKey] = useState(0);
  const [exports, setExports] = useState<ExportRecord[]>([]);
  const [imports, setImports] = useState<ImportRecord[]>([]);
  const [importRefreshKey, setImportRefreshKey] = useState(0);
  const [selectedCandidateIds, setSelectedCandidateIds] = useState<string[]>([]);
  const [sourcePreview, setSourcePreview] = useState<SourcePreview | null>(null);
  const sourceDialogRef = useRef<HTMLElement | null>(null);
  const sourceReturnFocusRef = useRef<HTMLElement | null>(null);
  const [selectedMemoryIds, setSelectedMemoryIds] = useState<string[]>([]);
  const [conflicts, setConflicts] = useState<MemoryConflict[]>([]);
  const [conflictRefreshKey, setConflictRefreshKey] = useState(0);
  const [selectedConflictIds, setSelectedConflictIds] = useState<string[]>([]);
  const [conflictSelectionMode, setConflictSelectionMode] = useState(false);
  const [exportFormat, setExportFormat] = useState<ExportFormat>("markdown");
  const [exportBusy, setExportBusy] = useState(false);
  const [activeExportId, setActiveExportId] = useState<string | null>(null);
  const [activeExportStatus, setActiveExportStatus] = useState<ExportStatus | null>(null);
  const [activeExportFormat, setActiveExportFormat] = useState<ExportFormat>("markdown");
  const [aiDisclosure, setAiDisclosure] = useState<AiDisclosure>({
    enabled: false,
    providerName: null,
    privacyUrl: null,
    dataTermsUrl: null,
  });
  const [importTitle, setImportTitle] = useState("");
  const [importText, setImportText] = useState("");
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [fileAiConsent, setFileAiConsent] = useState(false);
  const [fileSaving, setFileSaving] = useState(false);
  const [aiConsent, setAiConsent] = useState(false);
  const [importSaving, setImportSaving] = useState(false);
  const [activeImportId, setActiveImportId] = useState<string | null>(null);
  const pendingTextImportKeysRef = useRef(new Map<string, string>());
  const pendingFileImportKeysRef = useRef(new Map<string, string>());
  const pendingExportKeysRef = useRef(new Map<string, string>());
  const [importStatus, setImportStatus] = useState<ImportStatus | null>(null);
  const [importStatusMessage, setImportStatusMessage] = useState("");

  const previouslyOfflineRef = useRef(false);

  useEffect(() => {
    if (isOnline === false) {
      previouslyOfflineRef.current = true;
      return;
    }
    if (isOnline !== true || !previouslyOfflineRef.current) return;

    // Refresh safe reads after reconnection. Failed writes are never replayed.
    previouslyOfflineRef.current = false;
    setRefreshKey((value) => value + 1);
    setImportRefreshKey((value) => value + 1);
    setExportRefreshKey((value) => value + 1);
    setConflictRefreshKey((value) => value + 1);
  }, [isOnline]);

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
    const timer = setTimeout(() => setDebouncedQuery(query), 300);
    return () => clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    if (!user?.id) {
      setMemories([]);
      return;
    }
    if (debouncedQuery !== query) {
      setLoadingMemories(true);
      return;
    }
    const controller = new AbortController();
    const load = async () => {
      setLoadingMemories(true);
      setLoadError("");
      try {
        const params = new URLSearchParams();
        if (debouncedQuery.trim()) params.set("q", debouncedQuery.trim());
        if (section === "Memories" && memoryCategoryFilter !== "all") {
          params.set("category", memoryCategoryFilter);
        }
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
  }, [user?.id, query, debouncedQuery, refreshKey, section, memoryCategoryFilter]);

  useEffect(() => {
    if (!user?.id) { setConflicts([]); return; }
    const controller = new AbortController();
    const load = async () => {
      try {
        const response = await fetch(API_URL + "/v1/memory-conflicts", {
          credentials: "include",
          cache: "no-store",
          signal: controller.signal,
        });
        if (!response.ok) throw new Error("Unable to load your conflict reviews.");
        const result = await response.json() as { conflicts: MemoryConflict[] };
        setConflicts(result.conflicts);
      } catch (error) {
        if (error instanceof Error && error.name !== "AbortError") setNotice(error.message);
      }
    };
    void load();
    return () => controller.abort();
  }, [user?.id, conflictRefreshKey]);

  useEffect(() => {
    if (!user?.id) { setImports([]); return; }
    const controller = new AbortController();
    const load = async () => {
      try {
        const response = await fetch(API_URL + "/v1/imports", { credentials: "include", cache: "no-store", signal: controller.signal });
        if (!response.ok) throw new Error("Unable to load import history.");
        const result = await response.json() as { imports: ImportRecord[] };
        setImports(result.imports);
      } catch (error) {
        if (error instanceof Error && error.name !== "AbortError") setNotice(error.message);
      }
    };
    void load();
    return () => controller.abort();
  }, [user?.id, importRefreshKey]);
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
          setImportStatusMessage(userFacingError(error, "Import status is unavailable."));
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

  useEffect(() => {
    if (!user?.id) {
      setExports([]);
      return;
    }
    const controller = new AbortController();
    const load = async () => {
      try {
        const response = await fetch(API_URL + "/v1/exports", {
          credentials: "include",
          cache: "no-store",
          signal: controller.signal,
        });
        if (!response.ok) throw new Error("We couldn't load your export history.");
        const result = await response.json() as { exports: ExportRecord[] };
        setExports(result.exports);
      } catch (error) {
        if (error instanceof Error && error.name !== "AbortError") setNotice(error.message);
      }
    };
    void load();
    return () => controller.abort();
  }, [user?.id, exportRefreshKey]);

  useEffect(() => {
    if (!user?.id || !activeExportId) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const poll = async () => {
      try {
        const response = await fetch(API_URL + "/v1/exports/" + activeExportId, {
          credentials: "include",
          cache: "no-store",
        });
        if (!response.ok) throw new Error("We couldn't check the export status.");
        const result = await response.json() as { export: ExportRecord };
        if (cancelled) return;
        setActiveExportStatus(result.export.status);

        if (result.export.status === "completed") {
          setNotice("Your export is ready to download.");
          setExportRefreshKey((value) => value + 1);
          return;
        }
        if (result.export.status === "failed") {
          setNotice(result.export.message ?? "ORBIT couldn't prepare this export.");
          setExportRefreshKey((value) => value + 1);
          return;
        }
        timer = setTimeout(() => void poll(), 2_500);
      } catch (error) {
        if (!cancelled) {
          setNotice(userFacingError(error, "Export status is unavailable."));
          timer = setTimeout(() => void poll(), 5_000);
        }
      }
    };
    void poll();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [user?.id, activeExportId]);

  useEffect(() => {
    const confirmedIds = new Set(memories.filter((item) => item.status === "confirmed").map((item) => item.id));
    setSelectedMemoryIds((current) => current.filter((id) => confirmedIds.has(id)));
  }, [memories]);

  useEffect(() => {
    const candidateIds = new Set(memories.filter((item) => item.status === "candidate").map((item) => item.id));
    setSelectedCandidateIds((current) => current.filter((id) => candidateIds.has(id)));
  }, [memories]);

  useEffect(() => {
    const eligibleIds = new Set(memories
      .filter((item) => item.status === "candidate" || item.status === "confirmed")
      .map((item) => item.id));
    setSelectedConflictIds((current) => current.filter((id) => eligibleIds.has(id)));
  }, [memories]);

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
      setCategory(DEFAULT_MEMORY_CATEGORY);
      setNotice("Your memory has been saved.");
      setSection("Memories");
      setRefreshKey((value) => value + 1);
    } catch (error) {
      setNotice(userFacingError(error, "We couldn't save that memory."));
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
      const fingerprint = JSON.stringify({
        title: importTitle.trim() || "Pasted text",
        text: importText.trim(),
      });
      const idempotencyKey = getPendingIdempotencyKey(pendingTextImportKeysRef.current, fingerprint);
      const response = await fetch(API_URL + "/v1/imports/text", {
        method: "POST",
        credentials: "include",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": idempotencyKey,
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

      pendingTextImportKeysRef.current.delete(fingerprint);
      setActiveImportId(result.import.id);
      setImportStatus(result.import.status);
      setImportText("");
      setImportTitle("");
      setAiConsent(false);
      setNotice(result.message ?? "Your text was received.");
      setImportRefreshKey((value) => value + 1);
    } catch (error) {
      setNotice(userFacingError(error, "We couldn't import this text."));
    } finally {
      setImportSaving(false);
    }
  }

  async function submitFileImport(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedFile || !fileAiConsent || !aiDisclosure.enabled) return;
    setFileSaving(true);
    setNotice("");
    setImportStatusMessage("");
    setImportStatus(null);
    setActiveImportId(null);

    try {
      const fingerprint = await fileImportFingerprint(selectedFile);
      const idempotencyKey = getPendingIdempotencyKey(pendingFileImportKeysRef.current, fingerprint);
      const form = new FormData();
      form.append("file", selectedFile);
      const response = await fetch(API_URL + "/v1/imports/file", {
        method: "POST",
        credentials: "include",
        headers: { "Idempotency-Key": idempotencyKey, "X-ORBIT-AI-Consent": "true" },
        body: form,
      });
      const result = await response.json() as {
        error?: string;
        import?: { id: string; status: ImportStatus };
        message?: string;
      };
      if (!response.ok) throw new Error(result.error ?? "We couldn't upload this file.");
      if (!result.import) throw new Error("ORBIT accepted the file but did not return its status.");

      pendingFileImportKeysRef.current.delete(fingerprint);
      setActiveImportId(result.import.id);
      setImportStatus(result.import.status);
      setSelectedFile(null);
      setFileAiConsent(false);
      setNotice(result.message ?? "Your file was received.");
      setImportRefreshKey((value) => value + 1);
      const input = document.getElementById("import-file") as HTMLInputElement | null;
      if (input) input.value = "";
    } catch (error) {
      setNotice(userFacingError(error, "We couldn't upload this file."));
    } finally {
      setFileSaving(false);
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
      setNotice(userFacingError(error, "We couldn't update that memory."));
    }
  }

  function toggleCandidateSelection(id: string) {
    setSelectedCandidateIds((current) => current.includes(id)
      ? current.filter((item) => item !== id)
      : [...current, id]);
  }

  async function reviewCandidates(action: "confirm" | "reject") {
    if (selectedCandidateIds.length === 0) return;
    try {
      const response = await fetch(API_URL + "/v1/memories/bulk", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: selectedCandidateIds, action }),
      });
      const result = await response.json() as { error?: string; updatedCount?: number };
      if (!response.ok) throw new Error(result.error ?? "Unable to update these suggestions.");
      setSelectedCandidateIds([]);
      setNotice((result.updatedCount ?? 0) + " suggestions " + (action === "confirm" ? "saved." : "rejected."));
      setRefreshKey((value) => value + 1);
    } catch (error) {
      setNotice(userFacingError(error, "Unable to update these suggestions."));
    }
  }

  function toggleConflictSelection(id: string) {
    setSelectedConflictIds((current) => current.includes(id)
      ? current.filter((item) => item !== id)
      : current.length < 2 ? [...current, id] : [current[1], id]);
  }

  async function createMemoryConflict(kind: "conflict" | "duplicate") {
    if (selectedConflictIds.length !== 2) return;
    try {
      const response = await fetch(API_URL + "/v1/memory-conflicts", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ memoryIds: selectedConflictIds, kind }),
      });
      const result = await response.json() as { error?: string };
      if (!response.ok) throw new Error(result.error ?? "Unable to record this memory relationship.");
      setSelectedConflictIds([]);
      setConflictSelectionMode(false);
      setConflictRefreshKey((value) => value + 1);
      setNotice(kind === "conflict"
        ? "Conflict recorded. ORBIT will not choose which memory is correct."
        : "Possible duplicate recorded. Both memories remain separate.");
    } catch (error) {
      setNotice(userFacingError(error, "Unable to record this memory relationship."));
    }
  }

  async function markConflictReviewed(conflict: MemoryConflict) {
    try {
      const response = await fetch(API_URL + "/v1/memory-conflicts/resolve", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ memoryIds: [conflict.memory_a, conflict.memory_b] }),
      });
      const result = await response.json() as { error?: string };
      if (!response.ok) throw new Error(result.error ?? "Unable to mark this review complete.");
      setConflictRefreshKey((value) => value + 1);
      setNotice("Conflict review marked complete. Your memories were not merged or changed.");
    } catch (error) {
      setNotice(userFacingError(error, "Unable to mark this review complete."));
    }
  }

  async function deleteImport(id: string) {
    if (!window.confirm("Delete this import and its source text? Memories supported only by this import will also be removed.")) return;
    try {
      const response = await fetch(API_URL + "/v1/imports/" + id, { method: "DELETE", credentials: "include" });
      const result = await response.json() as { error?: string; message?: string };
      if (!response.ok) throw new Error(result.error ?? "Unable to delete this import.");
      setNotice(result.message ?? "Import deleted.");
      if (activeImportId === id) { setActiveImportId(null); setImportStatus(null); }
      setImportRefreshKey((value) => value + 1);
      setRefreshKey((value) => value + 1);
    } catch (error) {
      setNotice(userFacingError(error, "Unable to delete this import."));
    }
  }

  useEffect(() => {
    if (!sourcePreview) return;

    const dialog = sourceDialogRef.current;
    if (!dialog) return;

    const focusableSelector = [
      "button:not([disabled])",
      "a[href]",
      "input:not([disabled])",
      "textarea:not([disabled])",
      "select:not([disabled])",
      '[tabindex]:not([tabindex="-1"])',
    ].join(",");
    const focusableElements = () =>
      Array.from(dialog.querySelectorAll<HTMLElement>(focusableSelector))
        .filter((element) => element.getAttribute("aria-hidden") !== "true");
    const first = focusableElements()[0];
    (first ?? dialog).focus();

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setSourcePreview(null);
        return;
      }
      if (event.key !== "Tab") return;

      const elements = focusableElements();
      if (elements.length === 0) {
        event.preventDefault();
        dialog.focus();
        return;
      }

      const firstElement = elements[0];
      const lastElement = elements[elements.length - 1];
      const activeElement = document.activeElement;
      if (event.shiftKey && (activeElement === firstElement || !dialog.contains(activeElement))) {
        event.preventDefault();
        lastElement.focus();
      } else if (!event.shiftKey && (activeElement === lastElement || !dialog.contains(activeElement))) {
        event.preventDefault();
        firstElement.focus();
      }
    };

    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      const returnFocus = sourceReturnFocusRef.current;
      sourceReturnFocusRef.current = null;
      if (returnFocus?.isConnected) returnFocus.focus();
    };
  }, [sourcePreview]);

  async function viewSource(source: MemorySource) {
    const activeElement = document.activeElement;
    sourceReturnFocusRef.current = activeElement instanceof HTMLElement ? activeElement : null;
    try {
      const response = await fetch(API_URL + "/v1/sources/" + source.sourceId + "/passages/" + source.passageId, {
        credentials: "include", cache: "no-store",
      });
      const result = await response.json() as { source?: SourcePreview; error?: string };
      if (!response.ok || !result.source) throw new Error(result.error ?? "Unable to open this source.");
      setSourcePreview(result.source);
    } catch (error) {
      setNotice(userFacingError(error, "Unable to open this source."));
    }
  }

  async function deleteAccount(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!deleteAccountPassword) return;
    if (!window.confirm("Permanently delete your ORBIT account and all active memories, sources and exports? This cannot be undone.")) return;
    setDeleteAccountBusy(true);
    try {
      const result = await authClient.deleteUser({ password: deleteAccountPassword });
      if (result.error) throw new Error(result.error.message ?? "We could not start account deletion.");
      window.location.assign("/");
    } catch (error) {
      setNotice(userFacingError(error, "We could not start account deletion."));
    } finally {
      setDeleteAccountBusy(false);
      setDeleteAccountPassword("");
    }
  }

  async function revokeAiProcessingConsent() {
    if (!window.confirm("Pause automatic organisation? Pending suggestions will be cancelled. Your saved memories will remain.")) return;
    try {
      const response = await fetch(API_URL + "/v1/ai-processing-consent", {
        method: "DELETE",
        credentials: "include",
      });
      const result = await response.json() as { error?: string; message?: string };
      if (!response.ok) throw new Error(result.error ?? "Unable to pause automatic organisation.");
      setNotice(result.message ?? "Automatic organisation paused.");
      setActiveImportId(null);
      setImportStatus(null);
      setImportRefreshKey((value) => value + 1);
    } catch (error) {
      setNotice(userFacingError(error, "Unable to pause automatic organisation."));
    }
  }

  async function requestExport(selectedOnly: boolean) {
    if (selectedOnly && selectedMemoryIds.length === 0) return;
    setExportBusy(true);
    setNotice("");
    setActiveExportId(null);
    setActiveExportStatus(null);
    try {
      const normalizedMemoryIds = selectedOnly
        ? [...new Set(selectedMemoryIds)].sort()
        : undefined;
      const fingerprint = JSON.stringify({
        format: exportFormat,
        selection: normalizedMemoryIds ? { mode: "selected", memoryIds: normalizedMemoryIds } : { mode: "all_confirmed" },
      });
      const idempotencyKey = getPendingIdempotencyKey(pendingExportKeysRef.current, fingerprint);
      const response = await fetch(API_URL + "/v1/exports", {
        method: "POST",
        credentials: "include",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": idempotencyKey,
        },
        body: JSON.stringify({
          format: exportFormat,
          ...(selectedOnly ? { memoryIds: selectedMemoryIds } : {}),
        }),
      });
      const result = await response.json() as { error?: string; export?: { id: string; status: ExportStatus } };
      if (!response.ok) throw new Error(result.error ?? "We couldn't start your export.");
      if (!result.export) throw new Error("ORBIT accepted the export but did not return its status.");
      pendingExportKeysRef.current.delete(fingerprint);
      setActiveExportId(result.export.id);
      setActiveExportStatus(result.export.status);
      setActiveExportFormat(exportFormat);
      setSelectedMemoryIds([]);
      setNotice("ORBIT is preparing your export.");
    } catch (error) {
      setNotice(userFacingError(error, "We couldn't start your export."));
    } finally {
      setExportBusy(false);
    }
  }

  async function downloadExport(id: string, format: ExportFormat) {
    try {
      const response = await fetch(API_URL + "/v1/exports/" + id + "/download", {
        credentials: "include",
        cache: "no-store",
      });
      if (!response.ok) {
        const result = await response.json() as { error?: string };
        throw new Error(result.error ?? "We couldn't download this export.");
      }
      const blob = await response.blob();
      const objectUrl = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = objectUrl;
      anchor.download = "orbit-context-" + id + (format === "json" ? ".json" : ".md");
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1_000);
    } catch (error) {
      setNotice(userFacingError(error, "We couldn't download this export."));
    }
  }

  async function deleteExport(id: string) {
    if (!window.confirm("Delete this export file? This does not delete your memories.")) return;
    try {
      const response = await fetch(API_URL + "/v1/exports/" + id, {
        method: "DELETE",
        credentials: "include",
      });
      if (!response.ok) {
        const result = await response.json() as { error?: string };
        throw new Error(result.error ?? "We couldn't delete this export.");
      }
      setNotice("Export deletion was recorded. Its private file will be removed.");
      setExportRefreshKey((value) => value + 1);
    } catch (error) {
      setNotice(userFacingError(error, "We couldn't delete this export."));
    }
  }

  function toggleMemorySelection(id: string) {
    setSelectedMemoryIds((current) => current.includes(id)
      ? current.filter((item) => item !== id)
      : [...current, id]);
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
      setNotice(userFacingError(error, "We couldn't delete that memory."));
    }
  }

  if (sessionState.isPending) {
    return <main className="loading-screen"><span className="brand-mark">O</span><p>Opening your ORBIT...</p></main>;
  }

  if (!user) {
    return (
      <main className="public-home">
        <a className="brand public-brand" href="/"><span className="brand-mark">O</span>ORBIT</a>
        {isOnline === false && <p className="offline-banner" role="status">Your device reports that it is offline. Connect to the internet to sign in or create an account.</p>}
        <div className="public-copy">
          <p className="eyebrow">A PLACE FOR WHAT MATTERS</p>
          <h1>Your digital life.<br/><em>Your context. Your control.</em></h1>
          <p className="intro">Keep important information from your digital life in one place. Find it when you need it. Take it wherever you go.</p>
          <div className="public-actions"><Link className="primary-button" href="/login">Get started</Link><span>Already have an account? <Link href="/login">Sign in</Link></span></div>
        </div>
        <div className="public-bottom"><span>Private by design.</span><span>Built for continuity and control.</span><Link className="text-button" href="/privacy">Privacy</Link></div>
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
            <button key={item} className={section === item ? "nav-item active" : "nav-item"} aria-current={section === item ? "page" : undefined} onClick={() => setSection(item)}>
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

        {isOnline === false && <div className="offline-banner" role="status">Your device reports that it is offline. ORBIT needs a connection to load or save information. Actions that failed are not saved automatically; retry them after reconnecting.</div>}
        {notice && <div className="notice" role="status">{notice}<button onClick={() => setNotice("")} aria-label="Dismiss message">×</button></div>}
        {loadError && <div className="notice error" role="alert"><span>{loadError}</span><button className="notice-retry" onClick={() => setRefreshKey((value) => value + 1)}>Try again</button></div>}
        {sourcePreview && <div className="source-backdrop" role="presentation" onClick={() => setSourcePreview(null)}><section ref={sourceDialogRef} className="source-dialog" role="dialog" aria-modal="true" aria-labelledby="source-dialog-title" aria-describedby="source-dialog-excerpt" tabIndex={-1} onClick={(event) => event.stopPropagation()}><button className="source-close" onClick={() => setSourcePreview(null)} aria-label="Close source">×</button><p className="eyebrow">ORIGINAL SOURCE</p><h2 id="source-dialog-title">{sourcePreview.title}</h2><p id="source-dialog-excerpt" className="source-excerpt">{sourcePreview.text_excerpt}</p><button className="secondary-button" onClick={() => setSourcePreview(null)}>Close</button></section></div>}

        {section === "Home" && <>
          <div className="welcome">
            <p className="eyebrow">A PLACE FOR WHAT MATTERS</p>
            <h1>Your digital life.<br/><em>Your context. Your control.</em></h1>
            <p className="intro">Keep the important things from your digital life in one place. Find them when you need them. Take them wherever you go.</p>
          </div>
          <label className="search-wrap"><span aria-hidden="true">⌕</span><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search your information..." aria-label="Search your information"/></label>
          <div className="stats-row"><div><strong>{savedCount}</strong><span>{query.trim() ? "Matching saved" : "Saved memories"}</span></div><div><strong>{reviewCount}</strong><span>{query.trim() ? "Matching to review" : "To review"}</span></div></div>
          <div className="section-heading"><div><p className="eyebrow">YOUR SPACE</p><h2>Bring in what matters</h2></div><button className="text-button" onClick={() => setSection("Memories")}>View memories ↗</button></div>
          {aiDisclosure.enabled ? (
            <div className="action-grid">
              <button className="action-card" onClick={() => setSection("Import")}><span className="action-icon">↥</span><strong>Upload a file</strong><small>Bring in a document or conversation export.</small><b>↗</b></button>
              <button className="action-card" onClick={() => setSection("Import")}><span className="action-icon">✎</span><strong>Paste something</strong><small>Add text you want ORBIT to organise.</small><b>↗</b></button>
              <button className="action-card" onClick={() => setSection("Import")}><span className="action-icon">＋</span><strong>Create a memory</strong><small>Save something important in your own words.</small><b>↗</b></button>
            </div>
          ) : (
            <div className="action-grid manual-only">
              <button className="action-card" onClick={() => setSection("Import")}><span className="action-icon">＋</span><strong>Create a memory</strong><small>Save an important detail in your own words. This does not use AI processing.</small><b>↗</b></button>
              <p className="manual-only-note">Automatic organisation isn't available on this service yet. You can still save memories yourself. Pasted-text and file organisation will appear when the operator configures it.</p>
            </div>
          )}
          <div className="section-heading recent-heading"><div><p className="eyebrow">RECENTLY SAVED</p><h2>Your memories</h2></div></div>
          {loadingMemories ? <p className="empty-state" role="status">Loading your memories...</p> : memories.length > 0 ? <MemoryList memories={memories.slice(0, 3)} onEdit={(memory) => { setEditingId(memory.id); setEditingContent(memory.content); setSection("Memories"); }} onUpdate={updateMemory} onDelete={removeMemory} onViewSource={viewSource}/> : query.trim() ? <div className="empty-state" role="status"><p>No memories match “{query.trim()}”. Try another word or clear your search.</p><button className="text-button" onClick={() => setQuery("")}>Clear search</button></div> : <p className="empty-state">Your space is ready. Add a thought, document or conversation to begin.</p>}
        </>}

        {section === "Memories" && <>
          <div className="page-intro"><p className="eyebrow">YOUR INFORMATION</p><h1>Memories</h1><p className="intro">The details, ideas and decisions you choose to keep.</p></div>
          <label className="search-wrap"><span aria-hidden="true">⌕</span><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search memories..." aria-label="Search memories"/></label>
          <div className="export-options memory-filter">
            <label htmlFor="memory-category-filter">Filter by category</label>
            <select id="memory-category-filter" value={memoryCategoryFilter} onChange={(event) => setMemoryCategoryFilter(event.target.value as MemoryCategory | "all")}>
              <option value="all">All categories</option>
              {CATEGORIES.map((item) => <option key={item} value={item}>{item}</option>)}
            </select>
          </div>
          <div className="memory-toolbar"><span>{memories.length} {query.trim() || memoryCategoryFilter !== "all" ? "matching " : ""}{memories.length === 1 ? "memory" : "memories"}</span><button className="text-button" onClick={() => setSection("Import")}>＋ Add memory</button></div>
          <div className="export-controls">
            <div className="export-options">
              <label htmlFor="export-format">Export format</label>
              <select id="export-format" value={exportFormat} onChange={(event) => setExportFormat(event.target.value as ExportFormat)}>
                <option value="markdown">Markdown</option><option value="json">JSON</option>
              </select>
            </div>
            <button className="primary-button" disabled={exportBusy || selectedMemoryIds.length === 0} onClick={() => void requestExport(true)}>
              Export selected ({selectedMemoryIds.length})
            </button>
            <button className="secondary-button" disabled={exportBusy || savedCount === 0} onClick={() => void requestExport(false)}>
              Export all saved
            </button>
          </div>
          {reviewCount > 0 && <div className="bulk-review-toolbar">
            <div><strong>{selectedCandidateIds.length} of {reviewCount}</strong><span> suggestions selected</span></div>
            <div className="memory-actions">
              <button className="quiet-action" onClick={() => setSelectedCandidateIds(memories.filter((item) => item.status === "candidate").map((item) => item.id))}>Select all to review</button>
              <button disabled={selectedCandidateIds.length === 0} onClick={() => void reviewCandidates("confirm")}>Confirm selected</button>
              <button className="quiet-action danger-action" disabled={selectedCandidateIds.length === 0} onClick={() => void reviewCandidates("reject")}>Reject selected</button>
            </div>
          </div>}
          {memories.filter((item) => item.status === "candidate" || item.status === "confirmed").length > 1 && <div className="conflict-select-toolbar">
            {!conflictSelectionMode ? <>
              <div>
                <strong>Compare two memories</strong>
                <small>Record a possible conflict or duplicate. ORBIT will not choose a winner or merge them.</small>
              </div>
              <button className="secondary-button" onClick={() => { setSelectedConflictIds([]); setConflictSelectionMode(true); }}>Compare memories</button>
            </> : <>
              <div>
                <strong>{selectedConflictIds.length} of 2</strong><span> memories selected</span>
                <small>Choose two memories from the list below.</small>
              </div>
              <div className="memory-actions">
                <button className="quiet-action" onClick={() => { setSelectedConflictIds([]); setConflictSelectionMode(false); }}>Cancel</button>
                <button disabled={selectedConflictIds.length !== 2} onClick={() => void createMemoryConflict("conflict")}>Mark conflicting</button>
                <button className="quiet-action" disabled={selectedConflictIds.length !== 2} onClick={() => void createMemoryConflict("duplicate")}>Mark possible duplicate</button>
              </div>
            </>}
          </div>}
          {activeExportStatus && <div className="import-status" role="status">
            <strong>{activeExportStatus === "completed" ? "Export ready" : activeExportStatus === "failed" ? "Export needs attention" : "Preparing your export"}</strong>
            <span>{activeExportStatus === "completed" ? "Your confirmed memories are ready." : activeExportStatus === "failed" ? "This export could not be prepared. You can try again." : "You can continue using ORBIT while it is prepared."}</span>
            {activeExportStatus === "completed" && activeExportId && <button className="primary-button" onClick={() => void downloadExport(activeExportId, activeExportFormat)}>Download export</button>}
          </div>}
          {loadingMemories ? <p className="empty-state" role="status">Loading your memories...</p> : memories.length > 0 ? <MemoryList memories={memories} onEdit={(memory) => { setEditingId(memory.id); setEditingContent(memory.content); }} onUpdate={updateMemory} onDelete={removeMemory} onCancelEdit={() => setEditingId(null)} editingId={editingId} editingContent={editingContent} setEditingContent={setEditingContent} selectable selectedIds={selectedMemoryIds} onToggleSelection={toggleMemorySelection} reviewSelectable selectedReviewIds={selectedCandidateIds} onToggleReviewSelection={toggleCandidateSelection} conflictSelectable={conflictSelectionMode} selectedConflictIds={selectedConflictIds} onToggleConflictSelection={toggleConflictSelection} onViewSource={viewSource}/> : query.trim() || memoryCategoryFilter !== "all" ? <div className="empty-state" role="status"><p>No memories match your search and category filters.</p><button className="text-button" onClick={() => { setQuery(""); setMemoryCategoryFilter("all"); }}>Clear filters</button></div> : <p className="empty-state">Nothing here yet. Add your first memory or bring in some information.</p>}
          {conflicts.length > 0 && <section className="conflict-review-panel">
            <div className="section-heading"><div><p className="eyebrow">YOUR REVIEW</p><h2>Memories to compare</h2></div></div>
            <p>These pairs were linked by you. ORBIT will not decide which fact is correct or combine the memories.</p>
            {conflicts.map((conflict) => <article className="conflict-review-row" key={conflict.memory_a + ":" + conflict.memory_b}>
              <div className="conflict-review-kind">{conflict.kind === "conflict" ? "Possible conflict" : "Possible duplicate"}</div>
              <div className="conflict-memory-pair">
                <div><span className={"status-pill status-" + conflict.memory_a_status}>{conflict.memory_a_status === "confirmed" ? "Saved" : conflict.memory_a_status === "candidate" ? "To review" : "Rejected"}</span><p>{conflict.memory_a_content}</p></div>
                <div><span className={"status-pill status-" + conflict.memory_b_status}>{conflict.memory_b_status === "confirmed" ? "Saved" : conflict.memory_b_status === "candidate" ? "To review" : "Rejected"}</span><p>{conflict.memory_b_content}</p></div>
              </div>
              <button className="secondary-button" onClick={() => void markConflictReviewed(conflict)}>Mark reviewed</button>
            </article>)}
          </section>}
          <section className="export-history">
            <div className="section-heading"><div><p className="eyebrow">TAKE IT WITH YOU</p><h2>Recent exports</h2></div></div>
            {exports.length === 0 ? <p className="empty-state">Your export history will appear here.</p> : exports.map((item) => <div className="export-history-row" key={item.id}>
              <div><strong>{item.format.toUpperCase()} context</strong><small>{new Date(item.createdAt).toLocaleString()}</small></div>
              <span className={"status-pill status-" + (item.status === "completed" ? "confirmed" : item.status === "failed" ? "rejected" : "candidate")}>{item.status === "completed" ? "Ready" : item.status === "failed" ? "Failed" : "Preparing"}</span>
              <div className="memory-actions">
                {item.status === "completed" && <button onClick={() => void downloadExport(item.id, item.format)}>Download</button>}
                <button className="quiet-action danger-action" onClick={() => void deleteExport(item.id)}>Delete</button>
              </div>
            </div>)}
          </section>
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
              <textarea id="import-text" value={importText} onChange={(event) => setImportText(event.target.value)} placeholder="Paste something you want ORBIT to organise..." rows={8} maxLength={50000} required/>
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
            </form>
            <form className="panel" onSubmit={createMemory}>
              <div className="action-icon">＋</div><h2>Create a memory</h2>
              <p>Save a useful detail directly, in your own words. You stay in control of what is kept.</p>
              <textarea value={draft} onChange={(event) => setDraft(event.target.value)} placeholder="Write something important to you..." rows={6} maxLength={10000} required/>
              <label className="field-label" htmlFor="memory-category">Category</label>
              <select id="memory-category" value={category} onChange={(event) => setCategory(event.target.value as MemoryCategory)}>{CATEGORIES.map((item) => <option key={item}>{item}</option>)}</select>
              <button className="primary-button" disabled={saving || !draft.trim()}>{saving ? "Saving..." : "Save memory"}</button>
            </form>
          </div>
          <form className="panel file-import-panel" onSubmit={submitFileImport}>
            <div className="action-icon">↥</div><h2>Upload a file</h2>
            <p>Bring in a TXT, Markdown, PDF, DOCX or JSON conversation file. ORBIT will read it and suggest memories for you to review.</p>
            <label className="field-label" htmlFor="import-file">Choose a document</label>
            <input className="file-input" id="import-file" type="file" accept=".txt,.md,.pdf,.docx,.json,text/plain,text/markdown,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/json" onChange={(event) => setSelectedFile(event.target.files?.[0] ?? null)} />
            <p className="file-hint">{selectedFile ? selectedFile.name + " · " + (selectedFile.size / 1024 / 1024).toFixed(2) + " MB" : "Maximum file size: 10 MB. ZIP files are not supported."}</p>
            <label className="consent-row">
              <input type="checkbox" checked={fileAiConsent} onChange={(event) => setFileAiConsent(event.target.checked)} />
              <span>I agree to send text extracted from this file to <strong>{aiDisclosure.providerName ?? "ORBIT's external AI provider"}</strong> to suggest memories. ORBIT is not end-to-end encrypted.
                {aiDisclosure.privacyUrl && <> Read the <a href={aiDisclosure.privacyUrl} target="_blank" rel="noreferrer">provider privacy policy</a>.</>}
                {aiDisclosure.dataTermsUrl && <> Review its <a href={aiDisclosure.dataTermsUrl} target="_blank" rel="noreferrer">data-use and retention terms</a>.</>}
                {" "}<a href="/privacy" target="_blank" rel="noreferrer">ORBIT privacy details</a>.
              </span>
            </label>
            {!aiDisclosure.enabled && <p className="inline-notice">Automatic organisation is not configured yet. You can still create memories manually.</p>}
            <button className="primary-button" disabled={fileSaving || !selectedFile || !fileAiConsent || !aiDisclosure.enabled}>{fileSaving ? "Uploading..." : "Organise this file"}</button>
          </form>
          {activeImportId && importStatus && <div className="import-status import-status-wide" role="status">
            <strong>{importStatus === "ready_for_review" ? "Ready for review" : importStatus === "failed" ? "Import needs attention" : importStatus === "uploaded" ? "File received" : "Organising your information"}</strong>
            <span>{importStatusMessage || (importStatus === "ready_for_review" ? "Your suggestions are ready in Memories." : importStatus === "failed" ? "You can try again or create memories manually." : "You can leave this screen while ORBIT works.")}</span>
            {importStatus === "ready_for_review" && <button className="text-button" onClick={() => setSection("Memories")}>Review suggestions ↗</button>}
          </div>}
          <div className="panel import-history">
            <div className="section-heading"><div><p className="eyebrow">YOUR SOURCES</p><h2>Recent imports</h2></div></div>
            {imports.length === 0 ? <p className="empty-state">Your import history will appear here.</p> : imports.map((item) => <div className="import-history-row" key={item.id}>
              <div><strong>{item.title}</strong><small>{new Date(item.createdAt).toLocaleString()} · {item.sourceCount} source{item.sourceCount === 1 ? "" : "s"}</small></div>
              <span className={"status-pill " + (item.status === "ready_for_review" ? "status-confirmed" : item.status === "failed" ? "status-rejected" : "status-candidate")}>{importStatusLabel(item.status)}</span>
              <button className="quiet-action danger-action" onClick={() => void deleteImport(item.id)}>Delete</button>
            </div>)}
          </div>
        </>}

        {section === "Settings" && <>
          <div className="page-intro"><p className="eyebrow">YOUR ACCOUNT</p><h1>Settings</h1><p className="intro">Your account and information controls.</p></div>
          <div className="panel setting-card"><p className="eyebrow">SIGNED IN AS</p><h2>{user.name || user.email}</h2><p>{user.email}</p><span className={user.emailVerified ? "setting-status" : "setting-status pending"}>{user.emailVerified ? "Email verified" : "Email verification pending"}</span></div>
          <div className="panel setting-card"><h2>Your information stays yours.</h2><p>You can export confirmed memories, inspect their original source passages, delete imports and pause automatic AI processing.</p><div className="settings-actions"><button className="secondary-button" onClick={() => void revokeAiProcessingConsent()}>Pause automatic organisation</button><button className="secondary-button" onClick={() => void authClient.signOut()}>Sign out</button></div></div>
<form className="panel setting-card danger-setting" onSubmit={deleteAccount}>
  <p className="eyebrow">PERMANENT ACTION</p><h2>Delete your account</h2>
  <p>This removes your account identity and queues deletion of your active memories, imports, source files and exports. File cleanup runs in the background. This preview does not yet guarantee immediate removal from retained backups.</p>
  <label className="field-label" htmlFor="delete-account-password">Confirm your password</label>
  <input className="plain-input" id="delete-account-password" type="password" autoComplete="current-password" value={deleteAccountPassword} onChange={(event) => setDeleteAccountPassword(event.target.value)} required/>
  <button className="danger-button" disabled={deleteAccountBusy || !deleteAccountPassword}>{deleteAccountBusy ? "Deleting account..." : "Permanently delete account"}</button>
</form>
        </>}

        <footer><span>ORBIT</span><span>Your digital life. Your context. Your control.</span><Link className="text-button" href="/privacy">Privacy</Link></footer>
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
  selectable?: boolean;
  selectedIds?: string[];
  onToggleSelection?: (id: string) => void;
  reviewSelectable?: boolean;
  selectedReviewIds?: string[];
  onToggleReviewSelection?: (id: string) => void;
  conflictSelectable?: boolean;
  selectedConflictIds?: string[];
  onToggleConflictSelection?: (id: string) => void;
  onViewSource?: (source: MemorySource) => void;
}) {
  if (props.memories.length === 0) return <div className="empty-state">No memories found.</div>;
  return (
    <div className="memory-list">
      {props.memories.map((memory) => (
        <article className="memory-row" key={memory.id}>
          <div className="memory-category-wrap">
            {props.selectable && memory.status === "confirmed" && <input type="checkbox" className="memory-select" checked={props.selectedIds?.includes(memory.id) ?? false} onChange={() => props.onToggleSelection?.(memory.id)} aria-label={"Select memory: " + memory.content.slice(0, 80)}/>}
            {props.reviewSelectable && memory.status === "candidate" && <input type="checkbox" className="memory-select" checked={props.selectedReviewIds?.includes(memory.id) ?? false} onChange={() => props.onToggleReviewSelection?.(memory.id)} aria-label={"Select suggestion: " + memory.content.slice(0, 80)}/>}
            {props.conflictSelectable && (memory.status === "candidate" || memory.status === "confirmed") && <>
              <input type="checkbox" className="memory-select" checked={props.selectedConflictIds?.includes(memory.id) ?? false} onChange={() => props.onToggleConflictSelection?.(memory.id)} aria-label={"Select memory for comparison: " + memory.content.slice(0, 80)}/>
              <span className="memory-selection-label">Compare</span>
            </>}
            <span className="memory-category">{memory.category}</span>
          </div>
          <div className="memory-copy">
            {props.editingId === memory.id ? <>
              <textarea value={props.editingContent ?? memory.content} onChange={(event) => props.setEditingContent?.(event.target.value)} rows={3}/>
              <div className="memory-actions"><button onClick={() => void props.onUpdate(memory.id, { content: props.editingContent ?? memory.content })}>Save edit</button><button className="quiet-action" onClick={() => props.onCancelEdit?.()}>Cancel</button></div>
            </> : <>
              <p>{memory.content}</p>
              <small>{memory.origin === "user_written" ? "Written by you" : memory.user_edited_at ? "Suggested from your information · Edited by you" : "Suggested from your information"} · {new Date(memory.created_at).toLocaleDateString()}</small>
              {memory.sources && memory.sources.length > 0 && <div className="memory-source-links"><span>From</span>{memory.sources.map((source) => <button key={source.passageId} onClick={() => props.onViewSource?.(source)}>{source.title}</button>)}</div>}
              {memory.status === "candidate" && (memory.similar_memories?.length ?? 0) > 0 && <div className="memory-similar-note" role="note" aria-label="Possible similar memories">
                <strong>May be similar to</strong>
                <ul>
                  {memory.similar_memories?.map((similar) => <li key={similar.id}>
                    <span>{similar.content}</span>
                    <span className={"memory-similar-status status-pill status-" + similar.status}>{similar.status === "confirmed" ? "Saved" : "To review"}</span>
                  </li>)}
                </ul>
                <small>These memories stay separate. Review them before confirming this suggestion.</small>
              </div>}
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
