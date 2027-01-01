import { useEffect, useState } from 'react';
import { serverNowMs } from '../../services/serverClock';

/** The server's clock, read again every second. Timers run on after the app comes back from the background. */
export function useServerNow(): number {
  const [now, setNow] = useState(() => serverNowMs().ms);
  useEffect(() => {
    const id = setInterval(() => setNow(serverNowMs().ms), 1_000);
    return () => clearInterval(id);
  }, []);
  return now;
}
