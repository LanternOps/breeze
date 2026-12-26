import * as Sentry from '@sentry/astro';
import { Component, type ErrorInfo, type ReactNode } from 'react';

/**
 * What happened and where, without the error's own words: they can hold
 * whatever the component was drawing, the device name included.
 */
function withoutMessage(error: unknown): Error {
  const report = new Error('The remote desktop component failed to render');
  if (!(error instanceof Error)) return report;
  report.name = error.name;
  const frames = (error.stack ?? '')
    .replace(error.message, '')
    .split('\n')
    // `at name (url:1:2)`, or `name@url:1:2` in Firefox and Safari.
    .filter((line) => /^\s*at .+:\d+:\d+\)?$|@.+:\d+:\d+$/.test(line));
  report.stack = [`${report.name}: ${report.message}`, ...frames].join('\n');
  return report;
}

interface Props {
  /** The remote desktop is gone from the screen; show something else. */
  onCrash: () => void;
  children: ReactNode;
}

/** Without it, an error in the remote desktop component would leave an empty page. */
export class SessionErrorBoundary extends Component<Props, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: unknown, { componentStack }: ErrorInfo) {
    try {
      // React has logged the raw error, and what the console gets is a breadcrumb of the next report.
      Sentry.getIsolationScope().clearBreadcrumbs();
      Sentry.captureException(withoutMessage(error), {
        tags: { island: 'browser-desktop' },
        contexts: { react: { componentStack } },
      });
    } catch {
      // Reporting must not keep the card from showing.
    }
    this.props.onCrash();
  }

  render() {
    return this.state.failed ? null : this.props.children;
  }
}
