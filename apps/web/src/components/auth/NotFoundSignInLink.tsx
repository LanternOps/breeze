import { useHydrated } from '../../hooks/useHydrated';
import { useAuthStore } from '../../stores/auth';

/**
 * The "Sign in" link of the "page not found" page. The server does not know who
 * is signed in, so it always renders the link; a signed-in browser removes it
 * and is left with the dashboard link beside it.
 */
export default function NotFoundSignInLink({ href, label }: { href: string; label: string }) {
  const hydrated = useHydrated();
  const signedIn = useAuthStore((s) => s.isAuthenticated);
  if (hydrated && signedIn) return null;
  return (
    <a
      href={href}
      className="inline-flex h-10 items-center justify-center rounded-md border border-border px-4 text-sm font-medium text-foreground transition-colors hover:bg-muted"
    >
      {label}
    </a>
  );
}
