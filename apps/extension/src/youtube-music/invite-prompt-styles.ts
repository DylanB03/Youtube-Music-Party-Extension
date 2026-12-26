export const INVITE_PROMPT_STYLES = `
  :host {
    bottom: 24px;
    display: block;
    font-family: Inter, ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    position: fixed;
    right: 24px;
    width: min(380px, calc(100vw - 32px));
    z-index: 2147483647;
  }

  .prompt {
    border: 1px solid rgba(255, 255, 255, 0.12);
    border-radius: 20px;
    background:
      radial-gradient(circle at 92% 8%, rgba(255, 106, 53, 0.22), transparent 36%),
      #18181b;
    box-shadow: 0 20px 64px rgba(0, 0, 0, 0.55);
    color: #f5f3f0;
    padding: 20px;
  }

  .eyebrow {
    color: #ff6a35;
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.12em;
    margin: 0 0 8px;
    text-transform: uppercase;
  }

  h2 {
    font-size: 21px;
    line-height: 1.1;
    margin: 0;
    letter-spacing: -0.02em;
  }

  p {
    color: #b4aea8;
    font-size: 13px;
    line-height: 1.45;
    margin: 10px 0 16px;
  }

  .code {
    border: 1px solid rgba(255, 255, 255, 0.1);
    border-radius: 12px;
    background: #232328;
    color: #f5f3f0;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 17px;
    font-weight: 700;
    letter-spacing: 0.18em;
    margin-bottom: 14px;
    padding: 10px 12px;
    text-align: center;
  }

  .actions {
    display: flex;
    gap: 8px;
  }

  button {
    border: 0;
    border-radius: 999px;
    cursor: pointer;
    font: inherit;
    font-size: 13px;
    font-weight: 600;
    padding: 10px 14px;
  }

  .open {
    background: #ff6a35;
    color: #ffffff;
    flex: 1;
  }

  .open:hover:not(:disabled) {
    background: #ff7e50;
  }

  .dismiss {
    background: #2b2b31;
    color: #d7d2cc;
  }

  .dismiss:hover:not(:disabled) {
    background: #35353d;
  }

  button:disabled {
    cursor: wait;
    opacity: 0.65;
  }

  .error {
    color: #ff9a9a;
    margin-bottom: 0;
  }

  @media (max-width: 520px) {
    :host {
      bottom: 16px;
      left: 16px;
      right: 16px;
      width: auto;
    }
  }
`;
