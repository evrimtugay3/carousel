#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

project=/opt/carousel
proxy=charmapp-caddy-1
caddyfile=/opt/charmapp/Caddyfile
domain=carousel.evrimmutlu.io
upstream=carousel:3000

die() {
    printf '%s\n' "$*" >&2
    exit 1
}

read_live_config() {
    docker exec "$proxy" wget -qO- http://127.0.0.1:2019/config/
}

load_config() {
    docker exec -i "$proxy" caddy reload --config - < "$1"
}

same_json() {
    python3 - "$1" "$2" <<'PY'
import json
import sys

with open(sys.argv[1]) as first, open(sys.argv[2]) as second:
    sys.exit(0 if json.load(first) == json.load(second) else 1)
PY
}

adapt_config() {
    docker run --rm --entrypoint caddy \
        --mount "type=bind,src=$1,dst=/etc/caddy/Caddyfile,readonly" \
        "$image" adapt --config /etc/caddy/Caddyfile --adapter caddyfile
}

check_upstream() {
    docker exec "$proxy" wget -qO- "http://$upstream/api/health" |
        python3 -c 'import json, sys; sys.exit(0 if json.load(sys.stdin) == {"ok": True} else 1)'
}

cd "$project"
[[ -f compose.yaml && -f Dockerfile && -f public/index.html ]] || die 'Carousel source files are missing.'
exec 9>"$project/.deploy.lock"
flock -n 9 || die 'A Carousel deploy is already running.'

mount_source=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/etc/caddy/Caddyfile"}}{{.Source}}{{end}}{{end}}' "$proxy")
[[ "$mount_source" == "$caddyfile" && -f "$caddyfile" && ! -L "$caddyfile" ]] || die 'The Caddyfile mount has changed.'
docker network inspect -f '{{range .Containers}}{{println .Name}}{{end}}' charmapp_default |
    awk -v proxy="$proxy" '$0 == proxy { found=1 } END { exit !found }' || die 'Caddy is missing from charmapp_default.'
image=$(docker inspect -f '{{.Image}}' "$proxy")

mount_hash=$(docker exec "$proxy" sha256sum /etc/caddy/Caddyfile | awk '{print $1}')
host_hash=$(sha256sum "$caddyfile" | awk '{print $1}')
if [[ "$mount_hash" != "$host_hash" ]]; then
    printf '%s\n' 'Caddy has an older Caddyfile mount. Applying validated JSON to the running container.'
fi

mkdir -p "$project/caddy-backups"
backup=$(mktemp -d "$project/caddy-backups/$(date -u +%Y%m%dT%H%M%SZ).XXXXXX")
candidate=''
reload_attempted=0

cleanup() {
    local status=$?
    if (( status != 0 && reload_attempted )); then
        if read_live_config > "$backup/live-after-error.json" &&
            same_json "$backup/live-after-error.json" "$backup/candidate.json"; then
            if load_config "$backup/live.json" && read_live_config > "$backup/live-rollback.json" &&
                same_json "$backup/live.json" "$backup/live-rollback.json"; then
                printf '%s\n' 'Previous Caddy configuration restored.' >&2
            else
                printf 'Caddy rollback could not be verified. Backup at %s\n' "$backup" >&2
            fi
        elif ! same_json "$backup/live-after-error.json" "$backup/live.json"; then
            printf 'Caddy configuration changed during deployment. Backup at %s\n' "$backup" >&2
        fi
    fi
    if [[ -n "$candidate" ]]; then rm -f -- "$candidate"; fi
    exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

cp -p -- "$caddyfile" "$backup/Caddyfile"
read_live_config > "$backup/live.json"
adapt_config "$caddyfile" > "$backup/host.json"
same_json "$backup/host.json" "$backup/live.json" || die "Host and live Caddy configurations differ. Backup at $backup"

route_present=$(python3 - "$backup/host.json" "$domain" <<'PY'
import json
import sys

with open(sys.argv[1]) as source:
    servers = json.load(source)["apps"]["http"]["servers"]
print(int(any(
    sys.argv[2] in matcher.get("host", [])
    for server in servers.values()
    for route in server.get("routes", [])
    for matcher in route.get("match", [])
)))
PY
)

candidate=$(mktemp /opt/charmapp/.Carousel-Caddyfile.XXXXXX)
cp -p -- "$backup/Caddyfile" "$candidate"
if (( ! route_present )); then
    printf '\n%s {\n\treverse_proxy %s\n}\n' "$domain" "$upstream" >> "$candidate"
fi
adapt_config "$candidate" > "$backup/candidate.json"

python3 - "$backup/host.json" "$backup/candidate.json" "$domain" "$upstream" "$route_present" <<'PY'
import json
import sys

before_file, after_file, domain, upstream, route_present = sys.argv[1:]
expected_route = {
    "match": [{"host": [domain]}],
    "handle": [{"handler": "subroute", "routes": [{
        "handle": [{"handler": "reverse_proxy", "upstreams": [{"dial": upstream}]}],
    }]}],
    "terminal": True,
}

with open(before_file) as source:
    before = json.load(source)
with open(after_file) as source:
    after = json.load(source)

matches = []
for server in after["apps"]["http"]["servers"].values():
    routes = server.get("routes", [])
    for route in list(routes):
        if any(domain in matcher.get("host", []) for matcher in route.get("match", [])):
            matches.append(route)
            if route_present == "0":
                routes.remove(route)

if matches != [expected_route]:
    sys.exit("Carousel must have exactly one standard Caddy route to its Compose service.")
if before != after:
    sys.exit("The candidate modifies more than the Carousel route.")
PY

docker exec -i "$proxy" caddy validate --config - < "$backup/candidate.json"
docker compose up -d --build --wait --wait-timeout 90
check_upstream || die 'Carousel health check failed from Caddy.'

if (( route_present )); then
    printf '%s\n' 'Carousel service healthy and its Caddy route is already active.'
    exit 0
fi

cmp -s -- "$caddyfile" "$backup/Caddyfile" || die 'The Caddyfile changed during deployment.'
read_live_config > "$backup/live-before-reload.json"
same_json "$backup/live.json" "$backup/live-before-reload.json" || die 'The live Caddy configuration changed during deployment.'

reload_attempted=1
load_config "$backup/candidate.json"
read_live_config > "$backup/live-after-reload.json"
same_json "$backup/candidate.json" "$backup/live-after-reload.json" || die 'The reloaded Caddy configuration did not match the validated candidate.'
check_upstream || die 'Carousel health check failed after Caddy reload.'
cmp -s -- "$caddyfile" "$backup/Caddyfile" || die 'The Caddyfile changed during deployment.'

# Commit only after the live route and upstream both pass, so a failed reload leaves the host file intact.
mv -fT -- "$candidate" "$caddyfile"
candidate=''
reload_attempted=0
printf 'Carousel route active. Previous configuration saved at %s\n' "$backup"
