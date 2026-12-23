package bmr

import (
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strconv"
)

// The recovery writes with the rights of the system. So a link carries
// content only if the system made it, or if it leads to an existing folder
// of the user who made it. Any other link gives way to an ordinary folder.
//
// Who made a link is judged by the recorded owners of the link and of its
// folder, and by the machine before the first write: what the recovery
// creates itself belongs to the system and says nothing. A link that already
// stands on the machine as recorded is not judged.

const (
	// systemOwner stands for the system and for the account that runs the
	// recovery.
	systemOwner = ""
	// unknownOwner is nobody's owner, so nothing belongs to it.
	unknownOwner = "?"
)

var errUsersLink = errors.New("a link that carries no content is on the way")

// recordedOwner is the owner in the form of pathOwner.
func recordedOwner(o *manifestFileOwner) string {
	if o.UID == 0 || o.UID == os.Geteuid() {
		return systemOwner
	}
	return strconv.Itoa(o.UID)
}

// folderRecord is what the snapshot tells about a folder that a link stands
// in, or one above it.
type folderRecord struct {
	owner  string
	known  bool // owner is recorded
	link   bool // a link is recorded at its path
	walked bool // the backup went through it
}

// recordedFolders reads the records of the folders that links stand in.
func (r *recoveryLinks) recordedFolders(files []manifestFile) (map[string]*folderRecord, error) {
	folders := map[string]*folderRecord{}
	if err := r.each(func(l recordedLink) error {
		if l.mapped {
			return nil
		}
		for dir := filepath.Clean(l.dest); dir != filepath.Dir(dir); {
			dir = filepath.Dir(dir)
			k := r.key(dir)
			if folders[k] != nil {
				break
			}
			folders[k] = &folderRecord{}
		}
		return nil
	}); err != nil {
		return nil, err
	}
	for i := range files {
		f := &files[i]
		if f.Owner == nil || f.Kind != "dir" && f.Kind != "symlink" {
			continue
		}
		_, rt, ok := r.place(*f)
		if !ok || rt.mapped {
			continue
		}
		// Only a walk through the folder above records a folder or a link.
		if above := folders[r.key(filepath.Dir(filepath.Clean(rt.path)))]; above != nil {
			above.walked = true
		}
		if folder := folders[r.key(rt.path)]; folder != nil {
			owner := recordedOwner(f.Owner)
			if folder.known && folder.owner != owner {
				owner = unknownOwner
			}
			folder.owner, folder.known, folder.link = owner, true, folder.link || f.Kind == "symlink"
		}
	}
	return folders, nil
}

// leftOutAsUsual reports whether the backup went by the folder dir and left
// it out, as it does with a folder of the system that has the usual mode. It
// also leaves out the top folder of a selection, whoever owns that: so it
// must have gone through a folder above.
func (r *recoveryLinks) leftOutAsUsual(folders map[string]*folderRecord, dir string) bool {
	if f := folders[r.key(dir)]; f == nil || f.known {
		return false
	}
	for ; dir != filepath.Dir(dir); dir = filepath.Dir(dir) {
		if f := folders[r.key(dir)]; f != nil && f.link {
			return false
		}
		if above := folders[r.key(filepath.Dir(dir))]; above != nil && above.walked {
			return true
		}
	}
	return false
}

// judgeLinks finds the links that somebody else than the system can have
// made. Call it before the first write, when the carriers are known.
func (r *recoveryLinks) judgeLinks(files []manifestFile) error {
	r.madeBy, r.verdicts = map[string][]string{}, map[string]bool{}
	folders, err := r.recordedFolders(files)
	if err != nil {
		return err
	}
	type onMachine struct {
		owner  string
		others []string
		err    error
	}
	machine := map[string]onMachine{}
	return r.each(func(l recordedLink) error {
		if l.mapped {
			return nil
		}
		dir := filepath.Dir(filepath.Clean(l.dest))
		k := r.key(dir)
		now := func() onMachine {
			m, known := machine[k]
			if !known {
				m.owner, m.others, m.err = pathOwner(dir)
				machine[k] = m
			}
			return m
		}
		var users []string
		known := false
		if f := folders[k]; f != nil && f.known {
			users, known = append(users, f.owner), true
		}
		if l.file != nil && l.file.Owner != nil {
			users = append(users, recordedOwner(l.file.Owner))
			if !known {
				if m := now(); m.err == nil {
					users = append(users, m.owner)
				} else if !r.leftOutAsUsual(folders, dir) {
					users = append(users, unknownOwner)
				}
			}
		} else { // Windows, or an old snapshot: only the folder can tell.
			m := now()
			if m.err != nil {
				m.owner = unknownOwner
			}
			users = append(append(users, m.owner), m.others...)
		}
		users = slices.DeleteFunc(users, func(u string) bool { return u == systemOwner })
		if len(users) == 0 && r.depth(l.dest) == 0 {
			return nil
		}
		if info, err := os.Lstat(l.dest); err == nil && l.stands(info) {
			r.verdicts[r.key(l.dest)] = true
		} else if len(users) > 0 {
			// The same link can be recorded again.
			r.madeBy[r.key(l.dest)] = append(r.madeBy[r.key(l.dest)], users...)
		}
		return nil
	})
}

// mayCarry reports whether content may go through the link l.
func (r *recoveryLinks) mayCarry(l *recordedLink) bool {
	if len(r.madeBy) == 0 {
		return true
	}
	k := r.key(l.dest)
	if may, known := r.verdicts[k]; known {
		return may
	}
	r.verdicts[k] = false // For a link that leads back to itself.
	users := slices.Clone(r.madeBy[k])
	// Who made a link that gives way decided where the entries below it lie.
	for dir := filepath.Dir(filepath.Clean(l.dest)); dir != filepath.Dir(dir); dir = filepath.Dir(dir) {
		if above := r.carriers[r.key(dir)]; above != nil && (above.state == gaveWay || !r.mayCarry(&above.recordedLink)) {
			users = append(users, r.madeBy[r.key(dir)]...)
		}
	}
	r.verdicts[k] = len(users) == 0 || r.leadsToFolderOf(l, users, r.putLinkAt)
	return r.verdicts[k]
}

// leadsToFolderOf reports whether the place l leads to, at the end of all
// links, exists and belongs to the one user in users. at is for follow.
func (r *recoveryLinks) leadsToFolderOf(l *recordedLink, users []string, at func(place string) error) bool {
	target := withVolume(filepath.FromSlash(l.target), l.dest)
	if !filepath.IsAbs(target) {
		// Not cleaned: `..` counts from where a link before it leads.
		target = filepath.Dir(filepath.Clean(l.dest)) + string(filepath.Separator) + target
	}
	place, err := follow(target, at)
	if err != nil {
		return false
	}
	owner, _, err := pathOwner(place)
	return err == nil && owner != unknownOwner && !slices.ContainsFunc(users, func(u string) bool { return u != owner })
}
