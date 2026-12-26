type InviteCodeButtonProps = {
  inviteCode: string;
  inviteUrl?: string;
  disabled: boolean;
  reportFeedback: (feedback: {
    kind: "error" | "success";
    message: string;
  }) => void;
};

export function InviteCodeButton({
  inviteCode,
  inviteUrl,
  disabled,
  reportFeedback,
}: InviteCodeButtonProps) {
  async function copyText(text: string, successMessage: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      reportFeedback({ kind: "success", message: successMessage });
    } catch {
      reportFeedback({
        kind: "error",
        message: "Could not copy to clipboard.",
      });
    }
  }

  return (
    <div className="invite-code">
      <span>{inviteCode}</span>
      <div className="invite-copy-actions">
        <button
          className="copy-invite-button"
          type="button"
          disabled={disabled}
          aria-label={`Copy invite code ${inviteCode}`}
          onClick={() => void copyText(inviteCode, "Invite code copied.")}
        >
          <svg aria-hidden="true" viewBox="0 0 24 24">
            <rect x="8" y="8" width="11" height="11" rx="2" />
            <path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" />
          </svg>
          Code
        </button>
        {inviteUrl ? (
          <button
            className="copy-invite-button primary-subtle"
            type="button"
            disabled={disabled}
            aria-label="Copy shareable invite link"
            onClick={() => void copyText(inviteUrl, "Invite link copied.")}
          >
            <svg aria-hidden="true" viewBox="0 0 24 24">
              <path d="M10 13a5 5 0 0 0 7.07 0l2.83-2.83a5 5 0 0 0-7.07-7.07L11 4.93" />
              <path d="M14 11a5 5 0 0 0-7.07 0L4.1 13.83a5 5 0 1 0 7.07 7.07L13 19.07" />
            </svg>
            Link
          </button>
        ) : null}
      </div>
    </div>
  );
}
