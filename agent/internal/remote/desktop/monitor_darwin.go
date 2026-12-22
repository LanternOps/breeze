//go:build darwin && cgo

package desktop

/*
#cgo CFLAGS: -x objective-c -fobjc-arc
#cgo LDFLAGS: -framework CoreGraphics -framework AppKit

#include <CoreGraphics/CoreGraphics.h>
#include <AppKit/AppKit.h>
#include <string.h>

typedef struct {
    int x, y, width, height, primary;
    char name[128];
} breezeDisplayInfo;

// listDisplays fills out with the active displays in CGGetActiveDisplayList
// order, the order the capturers index by. Returns the count, or -1.
static int listDisplays(breezeDisplayInfo *out, int max) {
    CGDirectDisplayID ids[16];
    uint32_t n = 0;
    if (CGGetActiveDisplayList(16, ids, &n) != kCGErrorSuccess) return -1;
    if ((int)n > max) n = (uint32_t)max;
    NSArray<NSScreen *> *screens = [NSScreen screens];
    for (uint32_t i = 0; i < n; i++) {
        breezeDisplayInfo *d = &out[i];
        memset(d, 0, sizeof(*d));
        CGRect b = CGDisplayBounds(ids[i]);
        d->x = (int)b.origin.x;
        d->y = (int)b.origin.y;
        d->width = (int)CGDisplayPixelsWide(ids[i]);
        d->height = (int)CGDisplayPixelsHigh(ids[i]);
        CGDisplayModeRef mode = CGDisplayCopyDisplayMode(ids[i]);
        if (mode != NULL) {
            d->width = (int)CGDisplayModeGetPixelWidth(mode);
            d->height = (int)CGDisplayModeGetPixelHeight(mode);
            CGDisplayModeRelease(mode);
        }
        d->primary = CGDisplayIsMain(ids[i]) ? 1 : 0;
        for (NSScreen *s in screens) {
            NSNumber *num = s.deviceDescription[@"NSScreenNumber"];
            if (num != nil && num.unsignedIntValue == ids[i]) {
                // localizedName is macOS 10.15+.
                NSString *name = [s respondsToSelector:@selector(localizedName)] ? [s valueForKey:@"localizedName"] : nil;
                if (name != nil) strlcpy(d->name, name.UTF8String, sizeof(d->name));
                break;
            }
        }
    }
    return (int)n;
}
*/
import "C"

import "errors"

// ListMonitors enumerates the active displays. Width and height are pixels;
// X and Y are the display's origin in global points.
func ListMonitors() ([]MonitorInfo, error) {
	var raw [16]C.breezeDisplayInfo
	n := int(C.listDisplays(&raw[0], C.int(len(raw))))
	if n < 0 {
		return nil, errors.New("CGGetActiveDisplayList failed")
	}
	if n == 0 {
		return append([]MonitorInfo(nil), defaultMonitors...), nil
	}
	mons := make([]MonitorInfo, n)
	for i, d := range raw[:n] {
		mons[i] = MonitorInfo{
			Index:     i,
			Name:      C.GoString(&d.name[0]),
			Width:     int(d.width),
			Height:    int(d.height),
			X:         int(d.x),
			Y:         int(d.y),
			IsPrimary: d.primary != 0,
		}
		if mons[i].Name == "" {
			mons[i].Name = "Display"
		}
	}
	return mons, nil
}
