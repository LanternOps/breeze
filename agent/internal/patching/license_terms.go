package patching

import (
	"errors"
	"fmt"
)

// LicenseTermsSetter is implemented by providers whose updates can ask for
// license terms (today: WindowsUpdateProvider). The heartbeat hands the patch
// policy's decision to PatchManager.SetAutoAcceptLicenseTerms, which fans it
// out to every provider that implements this.
type LicenseTermsSetter interface {
	SetAutoAcceptLicenseTerms(accept bool)
}

// errLicenseTermsNotAccepted is what the person who started the install reads,
// so it names the switch to turn on.
var errLicenseTermsNotAccepted = errors.New(
	`license terms not accepted; turn on "Accept Windows Update license terms" in the patch policy`)

// ensureLicenseTerms decides whether an update may be downloaded and installed.
// nil means go on. accepted reads whether the update's terms are accepted
// already (true for an update without any), and accept accepts them. When the
// state cannot be read, the update goes on and Windows decides; with autoAccept
// it tries to accept them first.
func ensureLicenseTerms(accepted func() (bool, error), autoAccept bool, accept func() error) error {
	done, err := accepted()
	if err != nil {
		log.Warn("could not read whether the license terms are accepted", "error", err.Error())
		if autoAccept {
			if err := accept(); err != nil {
				log.Warn("accepting the license terms failed", "error", err.Error())
			}
		}
		return nil
	}
	if done {
		return nil
	}
	if !autoAccept {
		return errLicenseTermsNotAccepted
	}
	if err := accept(); err != nil {
		return fmt.Errorf("accepting the license terms failed: %w", err)
	}
	return nil
}
