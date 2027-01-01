import { formatViewerString } from '../strings/types';
import { useViewerStrings } from '../strings/StringsContext';

/** The user who was asked for after a lost line, and may not be the one in the picture. */
export interface AwayUser {
  name: string;
  /** The remote computer did not say who is there; else it is somebody else. */
  silent: boolean;
}

interface Props extends AwayUser {
  /** Whether the bar has a list of users to choose from. */
  canChoose: boolean;
  onContinue: () => void;
}

/**
 * Asks the operator to choose a user or to accept the one in the picture; until
 * then nothing is sent. It leaves the picture visible and takes no focus, so
 * that a key typed at that moment accepts nothing.
 */
export function UserAwayCard({ name, silent, canChoose, onContinue }: Props) {
  const strings = useViewerStrings();
  return (
    <div
      role="alert"
      data-testid="user-away"
      className="absolute left-1/2 top-3 z-30 w-[calc(100%-1.5rem)] max-w-md -translate-x-1/2 rounded border border-amber-700 bg-gray-900/95 px-4 py-3 text-sm text-gray-200 shadow-2xl"
    >
      <p className="mb-1 font-medium text-amber-200">{strings.userAwayTitle}</p>
      <p className="break-words">{formatViewerString(silent ? strings.userSilent : strings.userMissing, { name })}</p>
      <p className="mt-1">{canChoose ? strings.userAwayChoose : strings.userAwayOnly}</p>
      <div className="mt-3 flex justify-end">
        <button
          type="button"
          onClick={onContinue}
          className="rounded bg-gray-700 px-3 py-1.5 text-white hover:bg-gray-600"
        >
          {strings.userAwayContinue}
        </button>
      </div>
    </div>
  );
}
