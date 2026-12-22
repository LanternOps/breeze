package helper

// dirOwnerUID is -1 on Windows: createConfigTemp gives the config an explicit
// access list instead of an owner.
func dirOwnerUID(string) int { return -1 }
