package bmr

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strconv"
)

// The recovery writes with the rights of the system. So content goes through
// a link only if the system made it, or if it leads to a folder of the user
// who made it. The same holds for every further link on the way there.
//
// Its owner made a link, and so did everybody who can exchange the folder it
// stands in or one further up. The entry of a link records them all. An older
// snapshot has only the entries of the folders themselves, as far as there are
// any. For a link that the recovery creates, only the snapshot counts: without
// a record the link gives way to an ordinary folder. A link that stands already
// was not put there by the recovery. Its owner and that of its folder count, by
// their entries in the snapshot, or on the machine where there are none. It
// stays, and content that may not go through it is refused.

const (
	// systemOwner stands for the system and for the account that runs the
	// recovery.
	systemOwner = ""
	// unknownOwner is nobody's owner, so nothing belongs to it.
	unknownOwner = "?"
	// noOwner stands for records that contradict each other, or that the
	// backup could not read. Nothing belongs to it either, and no owner on the
	// machine takes its place.
	noOwner = "!"
)

var errLinkToCome = errors.New("a recorded link is still to come")

var errUsersLink = errors.New("a link that carries no content is on the way")

// recordedOwner is the owner in the form of ownerOf.
func recordedOwner(o *manifestFileOwner) string {
	if o.UID == 0 || o.UID == os.Geteuid() {
		return systemOwner
	}
	return strconv.Itoa(o.UID)
}

// maker holds the recorded owner of a link, and who else than the system can
// exchange the way to it.
type maker struct {
	link string
	way  []string
	// folder is the owner of the folder by its own entry. A link that stands
	// already is judged by it.
	folder string
}

// folderRecord is what the snapshot tells about a folder that a link stands
// in, or one above it.
type folderRecord struct {
	owner  string
	known  bool // owner is recorded
	link   bool // a link is recorded at its path
	walked bool // the backup went through it
	// byLinks holds who else than the system can exchange the way to the links
	// in it, by their entries. nil means no record.
	byLinks []string
}

// recordedFolders reads the records of the folders that links stand in.
func (r *recoveryLinks) recordedFolders(files []manifestFile) (map[string]*folderRecord, error) {
	folders := map[string]*folderRecord{}
	if err := r.each(func(l recordedLink) error {
		for dir := filepath.Clean(l.dest); !l.mapped && dir != filepath.Dir(dir); {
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
		if f.Owner == nil && f.PathUsers == nil || f.Kind != "dir" && f.Kind != "symlink" {
			continue
		}
		_, rt, ok := r.place(*f)
		if !ok || rt.mapped {
			continue
		}
		if above := folders[r.key(filepath.Dir(filepath.Clean(rt.path)))]; above != nil {
			// A folder has an entry only if the backup went through the one
			// above. A link has one also if it was selected itself.
			above.walked = above.walked || f.Kind == "dir"
			if f.Kind == "symlink" && f.PathUsers != nil {
				way := f.PathUsers.users()
				if above.byLinks != nil && !slices.Equal(above.byLinks, way) {
					way = []string{noOwner}
				}
				above.byLinks = way
			}
		}
		if folder := folders[r.key(rt.path)]; folder != nil && f.Owner != nil {
			owner := recordedOwner(f.Owner)
			if folder.known && folder.owner != owner {
				owner = noOwner
			}
			folder.owner, folder.known, folder.link = owner, true, folder.link || f.Kind == "symlink"
		}
	}
	return folders, nil
}

// users returns the recorded users in the form of ownerOf, never nil.
func (p *manifestPathUsers) users() []string {
	if p.Unknown || p.UIDs == nil {
		return []string{noOwner}
	}
	users := []string{}
	for _, uid := range p.UIDs {
		if u := recordedOwner(&manifestFileOwner{UID: uid}); u != systemOwner {
			users = append(users, u)
		}
	}
	return users
}

// wayTo returns who else than the system can exchange the folder dir or one
// further up. The links in dir record it. Without that, the entries of these
// folders count, or of a link in the place of one: who made it decided what
// lies below.
func (r *recoveryLinks) wayTo(folders map[string]*folderRecord, dir string) []string {
	users := []string{}
	for up := dir; ; up = filepath.Dir(up) {
		if f := folders[r.key(up)]; f != nil && f.known && f.owner != systemOwner {
			users = append(users, f.owner)
		}
		if up == filepath.Dir(up) {
			break
		}
	}
	if f := folders[r.key(dir)]; f != nil && f.byLinks != nil {
		if slices.ContainsFunc(users, func(u string) bool { return !slices.Contains(f.byLinks, u) }) {
			return []string{noOwner}
		}
		return f.byLinks
	}
	if owner := r.folderOwner(folders, dir); owner != systemOwner && !slices.Contains(users, owner) {
		users = append(users, owner)
	}
	return users
}

// folderOwner returns the owner of the folder dir by its entry. The backup
// leaves out a folder of the system that has the usual mode, but also the top
// folder of a selection, whoever owns that. So a folder without an entry is the
// system's only if the backup went through one above it.
func (r *recoveryLinks) folderOwner(folders map[string]*folderRecord, dir string) string {
	if f := folders[r.key(dir)]; f != nil && f.known && (!f.link || f.owner != systemOwner) {
		return f.owner // The system's link can lead to anybody's folder.
	}
	if dir == string(filepath.Separator) {
		return systemOwner // The root of a Unix system.
	}
	for ; dir != filepath.Dir(dir); dir = filepath.Dir(dir) {
		if f := folders[r.key(dir)]; f != nil && f.link {
			break
		}
		if above := folders[r.key(filepath.Dir(dir))]; above != nil && above.walked {
			return systemOwner
		}
	}
	return unknownOwner
}

// findMakers notes who made the recorded links, except those of the system.
func (r *recoveryLinks) findMakers(files []manifestFile) error {
	r.makers, r.verdicts, r.followed = map[string][]maker{}, map[string]bool{}, map[string]bool{}
	folders, err := r.recordedFolders(files)
	if err != nil {
		return err
	}
	return r.each(func(l recordedLink) error {
		dir := filepath.Dir(filepath.Clean(l.dest))
		m := maker{unknownOwner, r.wayTo(folders, dir), r.folderOwner(folders, dir)}
		if m.folder == unknownOwner && len(m.way) == 0 {
			m.folder = systemOwner
		}
		if l.file != nil && l.file.Owner != nil {
			m.link = recordedOwner(l.file.Owner)
		}
		if !l.mapped && (m.link != systemOwner || m.folder != systemOwner || len(m.way) > 0) {
			// The same link can be recorded again.
			r.makers[r.key(l.dest)] = append(r.makers[r.key(l.dest)], m)
		}
		return nil
	})
}

// users returns who else than the system made the link recorded at dest, or a
// carrier above it: who made that one decided where the entries below it lie.
func (r *recoveryLinks) users(dest string) (users []string) {
	for dir := filepath.Clean(dest); dir != filepath.Dir(dir); dir = filepath.Dir(dir) {
		k := r.key(dir)
		if len(dir) < len(filepath.Clean(dest)) && r.carriers[k] == nil {
			continue
		}
		for _, m := range r.makers[k] {
			users = append(append(users, m.link), m.way...)
		}
	}
	return slices.DeleteFunc(users, func(u string) bool { return u == systemOwner })
}

// mayCarry reports whether content may go through the link l, which the
// recovery is to create.
func (r *recoveryLinks) mayCarry(l *recordedLink) bool {
	k := r.key(l.dest)
	may, known := r.verdicts[k]
	if !known {
		r.verdicts[k] = false // For a link that leads back to itself.
		users := r.users(l.dest)
		may = len(users) == 0 || r.leadsHome(l.dest, l.target, users, r.putLinkAt)
		r.verdicts[k] = may
	}
	return may
}

// follows reports whether content may go through the link that stands at
// place, its real place. at is for the links on the way there.
func (r *recoveryLinks) follows(place string, at func(place string) error) bool {
	k := r.key(longNames(place))
	followed := r.followed
	if may, known := followed[k]; known {
		return may
	}
	followed[k] = true // A link that leads back to itself leads nowhere.
	makers, recorded := []maker(nil), false
	for _, l := range r.belongAt(place) {
		if l.standsAt(place) {
			makers, recorded = append(makers, r.makers[r.key(l.dest)]...), true
		}
	}
	if !recorded {
		makers = []maker{{unknownOwner, nil, unknownOwner}}
	}
	var users []string
	for _, m := range makers {
		if m.link == unknownOwner {
			m.link = ownerOf(place)
		}
		if m.folder == unknownOwner {
			m.folder = ownerOf(filepath.Dir(place))
		}
		users = append(users, m.link, m.folder)
	}
	users = slices.DeleteFunc(users, func(u string) bool { return u == systemOwner })
	target, err := os.Readlink(place)
	may := err == nil && r.leadsHome(place, target, users, at)
	followed[k] = may // Not kept if links changed on the way: r.followed is new then.
	return may
}

// passes is for follow: it stops at a link that content may not go through.
func (r *recoveryLinks) passes(place string) error { return r.pass(place, r.passes) }

func (r *recoveryLinks) pass(place string, at func(place string) error) error {
	if info, err := os.Lstat(place); err == nil && isLink(place, info) && !r.follows(place, at) {
		return errUsersLink
	}
	return nil
}

// maxNested bounds how many links are followed for one another, so that no
// chain uses up the stack. The system gives up long before (maxLinkHops).
const maxNested = 1000

// leadsHome reports whether the link at dest with the given target leads, at
// the end of all links, to an existing folder of the one user in users. A link
// without users only must not lead through one that content may not pass.
func (r *recoveryLinks) leadsHome(dest, target string, users []string, at func(place string) error) bool {
	if r.nested == maxNested {
		return false
	}
	r.nested++
	defer func() { r.nested-- }()
	target = withVolume(filepath.FromSlash(target), dest)
	if !filepath.IsAbs(target) {
		// Not cleaned: `..` counts from where a link before it leads.
		target = filepath.Dir(filepath.Clean(dest)) + string(filepath.Separator) + target
	}
	place, err := follow(target, at)
	if len(users) == 0 || err != nil {
		return len(users) == 0 && !errors.Is(err, errUsersLink)
	}
	owner := ownerOf(place)
	return owner != unknownOwner && !slices.ContainsFunc(users, func(u string) bool { return u != owner })
}

// replaceAt puts the recorded link at place before its turn if it may carry
// content and its folder is there. Another link stands at place, and content
// may not go through that one.
func (r *recoveryLinks) replaceAt(place string) bool {
	l := r.missingAt(place)
	if l == nil || r.refused(l.dest) || !r.leadsHome(l.dest, l.target, r.users(l.dest), r.passes) {
		return false
	}
	info, err := statFn(linkDestination(place, l.target))
	return err == nil && info.IsDir() && r.putAt(l, place) == nil
}

// look goes through the folder parent of an entry, link by link, and notes
// where it really is, and why nothing may be written there.
func (r *recoveryLinks) look(parent string) {
	if parent == r.seenParent && r.seenFolder != "" && (r.seenWait == r.mayWait || r.seenWait && !r.linkToCome) {
		return
	}
	r.seenWait = r.mayWait
	r.seenParent, r.barrier, r.linkToCome, r.passed, r.onWay = parent, "", false, nil, nil
	var onTheWay []string
	r.seenFolder, _ = follow(parent, func(place string) error {
		if r.mayWait && r.toCome(place) {
			r.linkToCome = true
			return errLinkToCome
		}
		info, err := os.Lstat(place)
		if err != nil || !isLink(place, info) {
			return nil
		}
		onTheWay = append(onTheWay, place)
		if links := r.belongAt(place); len(links) > 0 && !r.follows(place, r.passes) && !r.replaceAt(place) {
			leads, _ := os.Readlink(place)
			r.barrier = fmt.Sprintf("the link %s leads to %s, and content goes through a link only if it and the folder it stands in belong to the system, or to the owner of the folder it leads to. The same holds for every further link on the way. To get this content, recover it to another folder", links[0].orig, leads)
			return errUsersLink
		}
		for _, l := range r.soonAt(place) {
			if !l.standsAt(place) {
				r.barrier = fmt.Sprintf("%s is a link that leads to another place than the backed-up one", l.orig)
				return errUsersLink
			}
		}
		for _, l := range r.recordedAt(place) {
			if l.standsAt(place) {
				r.passed, r.onWay = l, append(r.onWay, r.key(longNames(place)))
				break
			}
		}
		return nil
	})
	if r.mayWait && r.barrier != "" {
		// The link that refuses can lead through one that is to come.
		_, err := follow(parent, func(place string) error {
			if r.toCome(place) {
				return errLinkToCome
			}
			return nil
		})
		r.linkToCome = errors.Is(err, errLinkToCome)
	}
	if r.mayWait && r.barrier == "" && !r.linkToCome {
		// No folder is created through a link that leads nowhere, but another
		// entry can bring the folder.
		r.linkToCome = slices.ContainsFunc(onTheWay, func(link string) bool {
			_, err := os.Stat(link)
			return os.IsNotExist(err)
		})
	}
}

// toCome reports whether a recorded link is still to come to place. One that
// comes late gives way to content, so nothing waits for it.
func (r *recoveryLinks) toCome(place string) bool {
	name := filepath.Base(place)
	if _, ok := r.linkNames[anySpelling(name)]; !ok && !r.shortNames && !canBeShort(name) {
		return false // Asked about every folder on every way.
	}
	if soon := r.soonAt(place); len(soon) > 0 {
		return !slices.ContainsFunc(soon, func(l *recordedLink) bool { return l.standsAt(place) })
	}
	l := r.missingAt(place)
	if l == nil {
		return false
	}
	// Another link can stand where a late one belongs since a link came back.
	// placeLateLinks sets it aside.
	info, err := os.Lstat(place)
	return r.late[r.key(l.dest)] == nil || err == nil && isLink(place, info)
}

// openWay creates the folder that a recorded link on the way to the entry f
// leads to if it is missing, as leadsToFolder does for a carrier. No folder can
// be created through the link itself. An error shows when f is written.
func (r *recoveryLinks) openWay(f manifestFile) {
	_, rt, ok := r.place(f)
	if !ok || r.blocked(rt.path, rt.mapped) != "" || rt.mapped || r.passed == nil || r.refused(rt.path) {
		return
	}
	l := r.passed
	if _, err := statFn(l.dest); err == nil {
		return
	}
	place, err := follow(l.dest, nil)
	if err != nil || r.carriers[r.key(l.dest)] != nil || recoverHostGOOS == "windows" && windowsRestorePathError(place) != nil {
		return
	}
	if _, err := os.Lstat(place); os.IsNotExist(err) {
		if r.mkdirAll(place) != nil {
			return
		}
		r.createdFor(place)
	}
	if l.file != nil && !linkOpensFolder(l.dest) {
		_ = l.remake()
	}
}

// mustWait reports whether the way to the entry f passes a link that is still
// to come, or one whose folder is. Without it the entry would end in another
// place, or nowhere.
func (r *recoveryLinks) mustWait(f manifestFile) bool {
	_, rt, ok := r.place(f)
	if !ok || rt.mapped {
		return false
	}
	r.mayWait = true
	r.look(filepath.Dir(filepath.Clean(rt.path)))
	r.mayWait = false
	return r.linkToCome
}

// blocked returns why the entry at dest must not be written.
func (r *recoveryLinks) blocked(dest string, mapped bool) string {
	if r == nil || mapped {
		return ""
	}
	r.look(filepath.Dir(filepath.Clean(dest)))
	return r.barrier
}
