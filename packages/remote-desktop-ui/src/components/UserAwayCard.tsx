import { formatViewerString } from '../strings/types';
import { useViewerStrings } from '../strings/StringsContext';

/** The user who was asked for after a lost line, and may not be the one in the picture. */
export interface AwayUser {
  /** Null: none was chosen, the one before was only accepted. */
  name: string | null;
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
 * then nothing is sent. It leaves the picture visible and the focus in it: the
 * picture swallows every key, Tab too, so that none accepts anything. At the bottom, as the
 * messages of the bar come down from the top.
 */
export function UserAwayCard({ name, silent, canChoose, onContinue }: Props) {
  const strings = useViewerStrings();
  return (
    <div
      role="alert"
      data-testid="user-away"
      className="absolute bottom-3 left-1/2 z-30 w-[calc(100%-1.5rem)] max-w-md -translate-x-1/2 rounded border border-amber-700 bg-gray-900/95 px-4 py-3 text-sm text-gray-200 shadow-2xl"
    >
      <p className="mb-1 font-medium text-amber-200">{strings.userAwayTitle}</p>
      <p className="break-words">{name === null ? strings.userUnknown : formatViewerString(silent ? strings.userSilent : strings.userMissing, { name })}</p>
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
