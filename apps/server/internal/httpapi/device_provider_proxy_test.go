package httpapi

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
)

func TestSetDeviceProviderProxyGoesThroughTheWorker(t *testing.T) {
	t.Parallel()
	fixture := setupProjectedSessionFixture(t)
	path := "/api/devices/" + fixture.deviceID + "/provider-proxies/antigravity_local"
	connection := newDaemonConnection(fixture.server.hub, nil)
	fixture.server.hub.connections[fixture.deviceID] = connection
	defer close(connection.done)

	requestForTest(t, fixture.server, http.MethodPut, path, `{"url":"http://proxy:3128","clear":true}`, http.StatusBadRequest)
	requestForTest(t, fixture.server, http.MethodPut, path, `{"url":"  "}`, http.StatusBadRequest)
	// Worker without provider_proxy_settings capability is asked to update.
	requestForTest(t, fixture.server, http.MethodPut, path, `{"clear":true}`, http.StatusConflict)

	connection.registrationMu.Lock()
	connection.registration.Capabilities = []string{providerProxySettingsCapability}
	connection.registrationMu.Unlock()
	asked := make(chan wsSetProviderProxyPayload, 3)
	answers := []wsProviderProxySet{
		{ProviderID: "antigravity_local"},
		{ProviderID: "antigravity_local", Proxy: "socks5h://proxy:1080", NoProxy: ".corp.internal"},
		{ProviderID: "antigravity_local", Error: "Invalid proxy address"},
	}
	go func() {
		for envelope := range connection.send {
			if envelope.Type != wsSetProviderProxyType {
				continue
			}
			var decoded wsSetProviderProxyPayload
			_ = json.Unmarshal(envelope.Payload, &decoded)
			asked <- decoded
			payload, _ := json.Marshal(answers[0])
			answers = answers[1:]
			_ = deliverDaemonResponse[wsProviderProxySet](connection, wsEnvelope{ID: envelope.ID, Type: wsProviderProxySetType, Payload: payload}, nil)
			if len(answers) == 0 {
				return
			}
		}
	}()

	requestForTest(t, fixture.server, http.MethodPut, path, `{"clear":true}`, http.StatusOK)
	if sent := <-asked; !sent.Clear || sent.ProviderID != "antigravity_local" {
		t.Fatalf("clear sent %+v", sent)
	}
	saved := requestForTest(t, fixture.server, http.MethodPut, path, `{"url":" socks5h://user:pw@proxy:1080 ","noProxy":" .corp.internal "}`, http.StatusOK).Body.String()
	if sent := <-asked; sent.URL != "socks5h://user:pw@proxy:1080" || sent.NoProxy != ".corp.internal" {
		t.Fatalf("set sent %+v", sent)
	}
	if !strings.Contains(saved, `"proxy":"socks5h://proxy:1080"`) || !strings.Contains(saved, `"noProxy":".corp.internal"`) || strings.Contains(saved, "pw@") {
		t.Fatalf("answer %s", saved)
	}
	refused := requestForTest(t, fixture.server, http.MethodPut, path, `{"url":"ftp://proxy"}`, http.StatusBadRequest).Body.String()
	<-asked
	if !strings.Contains(refused, "Invalid proxy address") {
		t.Fatalf("worker refusal must reach caller: %s", refused)
	}
}
