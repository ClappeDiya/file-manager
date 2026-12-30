'use client';

import { useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { AlertCircle, CheckCircle2 } from 'lucide-react';

export type DownloadState = 'idle' | 'checking' | 'started' | 'error';

// Even the headers can take a while on a slow or busy link.
const CHECK_TIMEOUT_MS = 30_000;

/** Whether the server has the file. Asks for the headers only. */
export async function fileIsAvailable(href: string, request: typeof fetch = fetch): Promise<boolean> {
  // AbortSignal.timeout is missing from older Safari, which the app supports.
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), CHECK_TIMEOUT_MS);
  try {
    return (await request(href, { method: 'HEAD', cache: 'no-store', signal: abort.signal })).ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** Hands the file to the browser's download manager, which can pause and resume it. */
export function startNativeDownload(href: string, name: string) {
  const link = document.createElement('a');
  link.href = href;
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
}

/** Starts the download if the file is there, and says which of the two happened. */
export async function requestDownload(href: string, name: string): Promise<'started' | 'error'> {
  if (!(await fileIsAvailable(href))) return 'error';
  startNativeDownload(href, name);
  return 'started';
}

type StatusProps = { state: DownloadState; href: string; name: string; size: string; onRetry: () => void };

export function DownloadStatus({ state, href, name, size, onRetry }: StatusProps) {
  // The live region stays in the page so that changes to it are announced.
  return (
    <div aria-live="polite" className="text-xs text-foreground-secondary">
      {state === 'checking' && <p className="mt-2">Checking the file…</p>}
      {state === 'started' && (
        <div className="mt-2 rounded-md border border-success bg-success-bg p-3 space-y-1 text-success-foreground">
          <p className="flex items-center gap-2 text-sm font-medium">
            <CheckCircle2 size={16} className="shrink-0" />
            Your download has started
          </p>
          <p className="break-all">
            {name} ({size})
          </p>
          <p>
            Look in your Downloads folder or your browser&apos;s download list (Ctrl+J on Windows and Linux), which
            also shows the progress.
          </p>
          <p>
            If the connection drops, open that list and choose Resume or Retry. Keep the partly downloaded file so
            the browser can continue from it.
          </p>
          <p>
            Nothing there?{' '}
            <a href={href} download={name}>
              Download again
            </a>
          </p>
        </div>
      )}
      {state === 'error' && (
        <div className="mt-2 rounded-md border border-error bg-error-bg p-3 text-error-foreground">
          <p className="flex items-start gap-2">
            <AlertCircle size={16} className="shrink-0" />
            The download did not start: the file could not be reached. Check your connection and try again.
          </p>
          <button type="button" onClick={onRetry} className="mt-2 font-medium underline underline-offset-4">
            Try again
          </button>
        </div>
      )}
    </div>
  );
}

type Props = { href: string; name: string; size: string; className?: string; children: ReactNode };

// A real link: it works without JavaScript, and modified clicks keep their
// usual meaning. The file is never read by the page.
export function DownloadLink({ href, name, size, className, children }: Props) {
  const [state, setState] = useState<DownloadState>('idle');
  const busy = useRef(false);

  async function start() {
    if (busy.current) return;
    busy.current = true;
    setState('checking');
    setState(await requestDownload(href, name));
    busy.current = false;
  }

  function handleClick(event: MouseEvent<HTMLAnchorElement>) {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    void start();
  }

  return (
    <>
      <a href={href} download={name} onClick={handleClick} className={className}>
        {children}
      </a>
      <DownloadStatus state={state} href={href} name={name} size={size} onRetry={() => void start()} />
    </>
  );
}

export function CopyChecksum({ value, name }: { value: string; name: string }) {
  const [result, setResult] = useState('');

  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setResult('Copied');
    } catch {
      setResult('Select the text to copy it');
    }
  }

  return (
    <>
      <button
        type="button"
        onClick={() => void copy()}
        className="font-medium text-primary underline underline-offset-4"
        aria-label={`Copy SHA-256 of ${name}`}
      >
        Copy
      </button>
      <span role="status" className="ml-2">
        {result}
      </span>
    </>
  );
}
