package collectors

import (
	"log/slog"
	"net"
	"os"
	"runtime"
	"strings"

	"github.com/shirou/gopsutil/v3/disk"
	psnet "github.com/shirou/gopsutil/v3/net"
)

// DiskInfo represents a single disk drive
type DiskInfo struct {
	MountPoint  string  `json:"mountPoint"`
	Device      string  `json:"device"`
	FSType      string  `json:"fsType"`
	TotalGB     float64 `json:"totalGb"`
	UsedGB      float64 `json:"usedGb"`
	FreeGB      float64 `json:"freeGb"`
	UsedPercent float64 `json:"usedPercent"`
	Health      string  `json:"health"`
	IsOSVolume  *bool   `json:"isOsVolume,omitempty"`
}

// NetworkAdapterInfo represents a network interface
type NetworkAdapterInfo struct {
	InterfaceName string `json:"interfaceName"`
	MACAddress    string `json:"macAddress"`
	IPAddress     string `json:"ipAddress"`
	IPType        string `json:"ipType"`
	IsPrimary     bool   `json:"isPrimary"`
}

// InventoryCollector collects disk and network inventory
type InventoryCollector struct{}

// NewInventoryCollector creates a new inventory collector
func NewInventoryCollector() *InventoryCollector {
	return &InventoryCollector{}
}

// partitionsFn is disk.Partitions, indirected so tests can simulate the
// partial-success contract described on CollectDisks.
var partitionsFn = disk.Partitions

// CollectDisks collects information about all mounted disk drives
func (c *InventoryCollector) CollectDisks() ([]DiskInfo, error) {
	// gopsutil's Windows implementation returns the drives it *did* enumerate
	// alongside a non-fatal warnings aggregate (`return ret, warnings.Reference()`).
	// A single unreadable volume — an empty card reader, a disconnected mapped
	// drive — fails GetVolumeInformation with "Access is denied" and populates
	// that aggregate, so treating any error as fatal throws away every healthy
	// disk on the machine and the endpoint reports no disk inventory at all.
	// Only fail when nothing was enumerated; on Linux/macOS a genuine error
	// yields no partitions, so that path is unchanged.
	partitions, err := partitionsFn(false)
	if err != nil && len(partitions) == 0 {
		return nil, err
	}
	if err != nil {
		slog.Warn("disk.Partitions reported warnings; continuing with enumerated drives", "error", err.Error())
	}

	var disks []DiskInfo
	seen := make(map[string]bool)
	var systemDrive, linuxOSMount string
	switch runtime.GOOS {
	case "windows":
		systemDrive = os.Getenv("SystemDrive")
	case "linux":
		linuxOSMount = linuxOSMountPoint()
	}

	for _, partition := range partitions {
		// Skip duplicates and special filesystems
		if seen[partition.Mountpoint] {
			continue
		}
		// Read-only images (squashfs snaps, erofs/composefs roots on
		// immutable distros) are always 100% full and are not storage.
		if isImagePartition(partition.Fstype, partition.Device) ||
			strings.HasPrefix(partition.Fstype, "tmpfs") ||
			strings.HasPrefix(partition.Fstype, "devfs") ||
			partition.Mountpoint == "" {
			continue
		}

		usage, err := disk.Usage(partition.Mountpoint)
		if err != nil {
			continue
		}

		// Skip very small partitions (< 100MB)
		if usage.Total < 100*1024*1024 {
			continue
		}

		seen[partition.Mountpoint] = true

		disks = append(disks, DiskInfo{
			MountPoint:  partition.Mountpoint,
			Device:      partition.Device,
			FSType:      partition.Fstype,
			TotalGB:     float64(usage.Total) / 1024 / 1024 / 1024,
			UsedGB:      float64(usage.Used) / 1024 / 1024 / 1024,
			FreeGB:      float64(usage.Free) / 1024 / 1024 / 1024,
			UsedPercent: usage.UsedPercent,
			Health:      "healthy",
			IsOSVolume:  osVolumeFlag(runtime.GOOS, systemDrive, linuxOSMount, partition.Mountpoint),
		})
	}

	return disks, nil
}

// windowsOSVolume leaves the identity unknown when the agent has no system drive.
func windowsOSVolume(systemDrive, mountPoint string) *bool {
	drive := strings.TrimRight(strings.TrimSpace(systemDrive), "/\\")
	if drive == "" {
		return nil
	}
	matches := strings.EqualFold(drive, strings.TrimRight(mountPoint, "/\\"))
	return &matches
}

// CollectNetworkAdapters collects information about network interfaces.
// It leaves out VPN tunnels without a MAC address; CollectHistoryAdapters has them.
func (c *InventoryCollector) CollectNetworkAdapters() ([]NetworkAdapterInfo, error) {
	interfaces, err := psnet.Interfaces()
	if err != nil {
		return nil, err
	}
	return networkAdaptersFrom(interfaces), nil
}

// isSkippedInterface reports whether the name is that of a loopback or container interface.
func isSkippedInterface(name string) bool {
	return name == "lo" || name == "lo0" ||
		strings.HasPrefix(name, "veth") ||
		strings.HasPrefix(name, "docker") ||
		strings.HasPrefix(name, "br-")
}

// networkAdaptersFrom selects the adapters to report, one entry for the IPv4
// and one for the IPv6 address of each.
func networkAdaptersFrom(interfaces []psnet.InterfaceStat) []NetworkAdapterInfo {
	var adapters []NetworkAdapterInfo

	for _, iface := range interfaces {
		// Skip loopback and virtual interfaces
		if isSkippedInterface(iface.Name) {
			continue
		}

		// Skip interfaces without MAC address (virtual interfaces)
		if iface.HardwareAddr == "" {
			continue
		}

		// Get the first IPv4 and IPv6 addresses
		var ipv4, ipv6 string
		for _, addr := range iface.Addrs {
			ip, _, err := net.ParseCIDR(addr.Addr)
			if err != nil {
				continue
			}
			if ip.To4() != nil && ipv4 == "" {
				ipv4 = ip.String()
			} else if ip.To4() == nil && ipv6 == "" {
				ipv6 = ip.String()
			}
		}

		// Add IPv4 entry if exists
		if ipv4 != "" {
			adapters = append(adapters, NetworkAdapterInfo{
				InterfaceName: iface.Name,
				MACAddress:    iface.HardwareAddr,
				IPAddress:     ipv4,
				IPType:        "ipv4",
				IsPrimary:     isPrimaryInterface(iface.Name),
			})
		}

		// Add IPv6 entry if exists (skip link-local)
		if ipv6 != "" && !strings.HasPrefix(ipv6, "fe80:") {
			adapters = append(adapters, NetworkAdapterInfo{
				InterfaceName: iface.Name,
				MACAddress:    iface.HardwareAddr,
				IPAddress:     ipv6,
				IPType:        "ipv6",
				IsPrimary:     false,
			})
		}
	}

	return adapters
}

// isPrimaryInterface checks if an interface is likely the primary network interface
func isPrimaryInterface(name string) bool {
	// Common primary interface names across platforms
	primaryNames := []string{"en0", "eth0", "ens33", "enp0s3", "wlan0", "Wi-Fi", "Ethernet"}
	for _, primary := range primaryNames {
		if name == primary {
			return true
		}
	}
	return false
}
