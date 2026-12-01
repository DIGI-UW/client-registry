# Upgrading

Notes for upgrading an existing client registry. Each section says which deployments it applies to.

## Match issue tags with a custom CRBaseURI

**Applies to:** deployments where `systems:CRBaseURI` is set to something other than `http://openclientregistry.org/fhir`. Deployments using the default have nothing to do.

Records with possible matches or conflicts carry a `potentialMatches` or `conflictMatches` tag, which the Actions Required screen lists. Earlier versions wrote these tags under `http://openclientregistry.org/fhir/matchIssues` whatever `systems:CRBaseURI` was set to, while the screens read and resolve them under `<CRBaseURI>/matchIssues`. On a deployment with a custom CRBaseURI, those flags never appeared on the screens, and the client registry now writes and removes them only under `<CRBaseURI>/matchIssues`, so the old tags are never cleared.

After upgrading, move the old tags to the configured system once. The flags then appear on the Actions Required screen and are resolved like any other. The script below does this through the FHIR server's `$meta-add` and `$meta-delete` operations. It needs `curl` and `jq`, and talks to the FHIR server directly rather than through the client registry.

```sh
#!/bin/sh
# Moves match issue tags from the default system to the one under the configured CRBaseURI.
# Set FHIR to fhirServer:baseURL, AUTH to fhirServer:username:password, and CR_BASE_URI to systems:CRBaseURI.
OLD="http://openclientregistry.org/fhir/matchIssues"
NEW="$CR_BASE_URI/matchIssues"

for code in potentialMatches conflictMatches; do
  case $code in
    potentialMatches) display="Potential Matches" ;;
    conflictMatches) display="Conflict On Match" ;;
  esac
  # Collect every flagged record first, following next links, then move each tag
  page=$(curl -sf -u "$AUTH" -H 'Cache-Control: no-cache' -G "$FHIR/Patient" \
    --data-urlencode "_tag=$OLD|$code" --data-urlencode "_elements=id" --data-urlencode "_count=200") \
    || { echo "Searching for $code failed" >&2; exit 1; }
  ids=""
  while :; do
    ids="$ids $(echo "$page" | jq -r '.entry[]?.resource.id')"
    url=$(echo "$page" | jq -r '.link[]? | select(.relation == "next") | .url')
    [ -n "$url" ] || break
    page=$(curl -sf -u "$AUTH" -H 'Cache-Control: no-cache' "$url") || { echo "Search failed: $url" >&2; exit 1; }
  done
  for id in $ids; do
    for op in meta-add meta-delete; do
      if [ $op = meta-add ]; then system=$NEW; else system=$OLD; fi
      body=$(jq -n --arg s "$system" --arg c "$code" --arg d "$display" \
        '{resourceType: "Parameters", parameter: [{name: "meta", valueMeta: {tag: [{system: $s, code: $c, display: $d}]}}]}')
      curl -sf -u "$AUTH" -H 'Content-Type: application/fhir+json' -X POST \
        -d "$body" "$FHIR/Patient/$id/\$$op" > /dev/null || echo "\$$op failed for Patient/$id" >&2
    done
    echo "Moved $code on Patient/$id"
  done
done
```

For example, save it as `move-match-issue-tags.sh` and run:

```sh
FHIR=http://localhost:8080/fhir AUTH=hapi:hapi CR_BASE_URI=http://example.org/fhir sh move-match-issue-tags.sh
```

It is safe to run again: records already moved no longer carry the old tag, so they aren't found.
