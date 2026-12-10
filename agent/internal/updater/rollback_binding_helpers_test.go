package updater

// testRollbackDigest stands in for the digest of a verified directive's
// signed bytes in tests that exercise the swap itself.
const testRollbackDigest = "abababababababababababababababababababababababababababababababab"

// bindingForSet is the binding the agent derives for a swap set: the
// directive it verified and the live path of each component.
func bindingForSet(set RollbackSwapSet) RollbackJournalBinding {
	paths := make(map[RollbackComponent]string, len(set.Artifacts))
	var order []RollbackComponent
	for _, artifact := range set.Artifacts {
		paths[artifact.Component] = artifact.LivePath
		order = append(order, artifact.Component)
	}
	return RollbackJournalBinding{DirectiveID: set.DirectiveID, DirectiveDigest: set.DirectiveDigest, ComponentPaths: paths, Components: order}
}
