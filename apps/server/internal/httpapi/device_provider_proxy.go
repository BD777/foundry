package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"
)

// providerProxySettingsCapability marks a worker that answers set_provider_proxy.
const providerProxySettingsCapability = "provider_proxy_settings"

type wsSetProviderProxyPayload struct {
	ProviderID string `json:"providerId"`
	URL        string `json:"url,omitempty"`
	NoProxy    string `json:"noProxy,omitempty"`
	Clear      bool   `json:"clear,omitempty"`
}

type wsProviderProxySet struct {
	ProviderID string `json:"providerId,omitempty"`
	// Proxy is the saved proxy's scheme, host and port; empty once cleared.
	Proxy   string `json:"proxy,omitempty"`
	NoProxy string `json:"noProxy,omitempty"`
	Error   string `json:"error,omitempty"`
}

// setDeviceProviderProxy saves or clears a per-provider outbound proxy on an
// online device (provider-proxies.json), independent of the Worker's own proxy.
// Credentials in rawURL are forwarded directly to the device and never stored
// or logged on the server.
func (s *Server) setDeviceProviderProxy(
	ctx context.Context,
	deviceID string,
	providerID string,
	rawURL *string,
	noProxy *string,
	clear bool,
) (wsProviderProxySet, error) {
	providerID = strings.TrimSpace(providerID)
	if providerID == "" || len(providerID) > 200 {
		return wsProviderProxySet{}, &statusError{http.StatusBadRequest, errors.New("providerId is required")}
	}
	payload := wsSetProviderProxyPayload{ProviderID: providerID}
	switch {
	case clear && rawURL == nil:
		payload.Clear = true
	case !clear && rawURL != nil && strings.TrimSpace(*rawURL) != "" && len(*rawURL) <= 2048:
		payload.URL = strings.TrimSpace(*rawURL)
		if noProxy != nil {
			trimmed := strings.TrimSpace(*noProxy)
			if len(trimmed) > 2048 {
				return wsProviderProxySet{}, &statusError{http.StatusBadRequest, errors.New("noProxy is too long")}
			}
			payload.NoProxy = trimmed
		}
	default:
		return wsProviderProxySet{}, &statusError{http.StatusBadRequest, errors.New("Give a proxy address (http://, https://, socks5:// or socks5h://), or ask to clear the proxy.")}
	}
	connection := s.hub.connectionFor(deviceID)
	if connection == nil {
		return wsProviderProxySet{}, &statusError{http.StatusConflict, errors.New("device is offline; connect it before changing its provider proxy")}
	}
	if !connection.hasCapability(providerProxySettingsCapability) {
		return wsProviderProxySet{}, &statusError{http.StatusConflict, errors.New("This device's Worker is too old to configure provider proxies; update the Worker first.")}
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return wsProviderProxySet{}, err
	}
	reqCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	value, err := daemonRequest[wsProviderProxySet](reqCtx, connection, wsSetProviderProxyType, encoded)
	if err != nil {
		return wsProviderProxySet{}, &statusError{http.StatusBadGateway, err}
	}
	if value.Error != "" {
		return wsProviderProxySet{}, &statusError{http.StatusBadRequest, errors.New(value.Error)}
	}
	if value.ProviderID == "" {
		value.ProviderID = providerID
	}
	return value, nil
}

// handleSetDeviceProviderProxy saves or clears a device's outbound proxy for
// one model provider (http://, https://, socks5:// or socks5h://).
func (s *Server) handleSetDeviceProviderProxy(w http.ResponseWriter, r *http.Request) {
	var body struct {
		URL     *string `json:"url"`
		NoProxy *string `json:"noProxy"`
		Clear   bool    `json:"clear"`
	}
	if err := decodeStrictJSON(http.MaxBytesReader(w, r.Body, 8<<10), &body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	deviceID := strings.TrimSpace(r.PathValue("deviceId"))
	providerID := strings.TrimSpace(r.PathValue("providerId"))
	result, err := s.setDeviceProviderProxy(r.Context(), deviceID, providerID, body.URL, body.NoProxy, body.Clear)
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"providerId": result.ProviderID,
		"proxy":      result.Proxy,
		"noProxy":    result.NoProxy,
	})
}
