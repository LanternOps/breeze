package helper

// dirOwnerUID is -1 on Windows: the config's ACL comes from its directory.
func dirOwnerUID(string) int { return -1 }
