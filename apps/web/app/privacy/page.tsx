export default function PrivacyPage() {
  return (
    <main className="privacy-page">
      <a className="brand" href="/"><span className="brand-mark">O</span>ORBIT</a>
      <article className="privacy-content">
        <p className="eyebrow">YOUR INFORMATION, YOUR CONTROL</p>
        <h1>How ORBIT handles your information</h1>
        <p>ORBIT stores the information you choose to bring into your account so you can organise it, find it and take it elsewhere.</p>

        <h2>What happens when you paste text for automatic organisation?</h2>
        <p>ORBIT stores your pasted text as a private source in its database. When you choose “Organise this text”, ORBIT sends the relevant text passages to the hosted AI provider configured by the service. The provider returns suggested memories and source references. ORBIT validates those suggestions and saves them as candidates for your review.</p>
        <p>AI suggestions are not automatically confirmed. You decide what to keep, edit or reject.</p>

        <h2>Who can process the text?</h2>
        <p>ORBIT's application and database operators can technically access stored information to operate and support the service. The configured AI provider receives the text passages needed for extraction. ORBIT is not end-to-end encrypted in this version.</p>
        <p>Before enabling imports for public users, ORBIT must identify the provider and publish its applicable privacy, security, data-use and retention terms here. Do not import information that you are not comfortable processing through the configured provider.</p>

        <h2>What ORBIT does not do</h2>
        <p>ORBIT does not sell personal information or use advertising. It is designed so that user data is not included in application logs or background-job payloads.</p>

        <h2>Your control</h2>
        <p>You can review, edit, reject and delete memories. Source and account deletion controls are still being built. Do not treat this preview as a guarantee that all deletion and backup-purge flows are already implemented.</p>

        <h2>Service status</h2>
        <p>ORBIT is under active development. The current text-import feature is available only when the hosted AI provider and background worker have been configured by the operator. The public preview is not a finished production service.</p>
        <p><a href="/">Return to ORBIT</a></p>
      </article>
    </main>
  );
}
