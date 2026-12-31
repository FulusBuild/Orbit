"use client";

import { useEffect, useState } from "react";

type AiDisclosure = {
  enabled: boolean;
  providerName: string | null;
  privacyUrl: string | null;
  dataTermsUrl: string | null;
};

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000";

export default function PrivacyPage() {
  const [ai, setAi] = useState<AiDisclosure>({
    enabled: false,
    providerName: null,
    privacyUrl: null,
    dataTermsUrl: null,
  });

  useEffect(() => {
    let cancelled = false;
    fetch(API_URL + "/v1/public-config", { cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) return null;
        return await response.json() as { aiProcessing?: AiDisclosure };
      })
      .then((config) => {
        if (!cancelled && config?.aiProcessing) setAi(config.aiProcessing);
      })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, []);

  return (
    <main className="privacy-page">
      <a className="brand" href="/"><span className="brand-mark">O</span>ORBIT</a>
      <article className="privacy-content">
        <p className="eyebrow">YOUR INFORMATION, YOUR CONTROL</p>
        <h1>How ORBIT handles your information</h1>
        <p>ORBIT stores the information you choose to bring into your account so you can organise it, find it and take it elsewhere.</p>

        <h2>What happens when you bring information into ORBIT?</h2>
        <p>When you paste text, ORBIT stores it as a private source and keeps its passages in the application database. When you upload a supported document, ORBIT keeps the original file in private file storage and stores extracted passages and source details in the database.</p>
        <p>Automatic organisation is optional. Only when it is enabled and you explicitly agree, ORBIT sends the relevant text passages to the hosted AI provider configured for this service. The provider returns suggested memories and source references. ORBIT validates those suggestions and saves them as candidates for your review.</p>
        <p>AI suggestions are not automatically confirmed. You decide what to keep, edit or reject. You can also create memories yourself without using AI.</p>

        <h2>Which AI provider receives the text?</h2>
        {ai.enabled && ai.providerName ? (
          <>
            <p>The provider currently configured for this ORBIT service is <strong>{ai.providerName}</strong>.</p>
            <p>
              {ai.privacyUrl && <>Read its <a href={ai.privacyUrl} target="_blank" rel="noreferrer">privacy policy</a>. </>}
              {ai.dataTermsUrl && <>Review its <a href={ai.dataTermsUrl} target="_blank" rel="noreferrer">data-use and retention terms</a>.</>}
            </p>
          </>
        ) : (
          <p>Automatic AI processing is not currently configured for this service. It will remain unavailable until a provider and its privacy and data-use terms have been identified.</p>
        )}

        <h2>Who can process the text?</h2>
        <p>ORBIT's application and database operators can technically access stored information to operate and support the service. The configured AI provider receives the text passages needed for extraction. ORBIT is not end-to-end encrypted in this version.</p>
        <p>Do not import information that you are not comfortable processing through the configured provider.</p>

        <h2>What ORBIT does not do</h2>
        <p>ORBIT does not sell personal information or use advertising. It is designed so that user data is not included in application logs or background-job payloads.</p>

        <h2>Your control</h2>
        <p>You can create and edit memories, review and confirm suggestions, reject suggestions you do not want, inspect their supporting source passages, and delete memories. You can delete an individual source or an entire import. Deletion cancels pending work and removes suggestions supported only by the deleted source; a memory with another independent source may remain.</p>
        <p>You can also pause automatic AI processing in Settings. This withdraws processing consent and cancels pending work. It does not delete information already stored. The next time you import content for automatic organisation, ORBIT will ask for your consent again.</p>
        <p>Account deletion revokes the account's sign-in access and starts a background cleanup of its active application data and private files. File cleanup is retried if a storage operation fails, so it may not finish at the same moment you submit the request.</p>

        <h2>Backups and deletion</h2>
        <p>Older database and file backups may contain copies of information that has since been deleted from the live service. Those copies are not removed immediately when you delete a source, import or account. The backup-retention policy and the independent deletion record needed to reconcile restored backups are still release requirements for this preview. A restore made from an older backup must not be used to serve users until deletion reconciliation has been completed.</p>

        <h2>What ORBIT does not do</h2>
        <p>ORBIT does not sell personal information or use advertising. Raw source text is not placed in background-job payloads and is not intended to be written to application logs. ORBIT is not end-to-end encrypted in this version, so the service operator can technically access stored information.</p>

        <h2>Service status</h2>
        <p>ORBIT is under active development and this preview is not a finished production service. File and pasted-text organisation is available only when the operator has configured the hosted AI provider and background worker. Manual memory creation remains available without AI processing.</p>
        <p><a href="/">Return to ORBIT</a></p>
      </article>
    </main>
  );
}
