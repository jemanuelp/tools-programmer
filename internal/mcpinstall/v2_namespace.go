package mcpinstall

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
)

func validV2Namespace(value string) bool {
	if len(value) != 32 {
		return false
	}
	for _, char := range value {
		if !(char >= '0' && char <= '9') && !(char >= 'a' && char <= 'f') {
			return false
		}
	}
	return true
}

func newV2Namespace() (string, error) {
	var bytes [16]byte
	if _, err := rand.Read(bytes[:]); err != nil {
		return "", errors.New("tracking namespace generation unavailable")
	}
	return hex.EncodeToString(bytes[:]), nil
}

// v2NamespaceOptions prepares an owned native plugin entry before publication.
// It does not write configuration or native storage. The installer must publish
// the returned entry atomically before activating the plugin under exclusive
// setup ownership. This helper provides no lock or conditional filesystem write.
func v2NamespaceOptions(options map[string]any, generate func() (string, error)) (map[string]any, error) {
	namespace, exists := options["runtimeNamespace"]
	if exists {
		value, ok := namespace.(string)
		if !ok || !validV2Namespace(value) {
			return nil, errors.New("existing tracking namespace requires explicit resolution")
		}
	} else {
		value, err := generate()
		if err != nil {
			return nil, errors.New("tracking namespace generation unavailable")
		}
		if !validV2Namespace(value) {
			return nil, errors.New("generated tracking namespace is invalid")
		}
		namespace = value
	}
	result := make(map[string]any, len(options)+1)
	for key, value := range options {
		result[key] = value
	}
	result["runtimeNamespace"] = namespace
	return result, nil
}
