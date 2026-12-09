package main

import (
	"testing"
	"time"
)

func TestMaintenanceHoursAreReadFromTheEnvironment(t *testing.T) {
	t.Parallel()
	if hours, err := parseMaintenanceHours(""); hours != nil || err != nil {
		t.Fatalf("empty = %+v, %v; want the default", hours, err)
	}
	hours, err := parseMaintenanceHours("01:30-05:00 Asia/Shanghai")
	if err != nil || hours.From != 90*time.Minute || hours.To != 5*time.Hour || hours.Location == nil || hours.Location.String() != "Asia/Shanghai" {
		t.Fatalf("parsed = %+v, %v", hours, err)
	}
	if hours, err := parseMaintenanceHours("00:00-06:00"); err != nil || hours.Location != nil {
		t.Fatalf("without a zone = %+v, %v; want the server's zone", hours, err)
	}
	for _, bad := range []string{"6-0", "06:00-01:00", "00:00-06:00 Mars/Base", "midnight"} {
		if _, err := parseMaintenanceHours(bad); err == nil {
			t.Fatalf("%q read without an error", bad)
		}
	}
	cfg := loadConfig(func(key string) string {
		if key == "FOUNDRY_MAINTENANCE_HOURS" {
			return "06:00-01:00"
		}
		return ""
	})
	if err := validateSettings(cfg); err == nil {
		t.Fatal("a server with unreadable maintenance hours would start")
	}
}
