#!/bin/sh
# usage: scan-candidate.sh owner/repo   (run via bin/vigil-env). Read-only clone + Sonar scan + issue count.
set -u
slug="$1"; name=$(basename "$slug" | tr 'A-Z.' 'a-z-'); key="${SONAR_ORG}_cand-${name}"
dir="$HOME/oss/vigil/.work/cand/$name"
[ -d "$dir" ] || git clone -q --depth 1 "https://github.com/$slug" "$dir" || { echo "$slug CLONE_FAIL"; exit 1; }
curl -sS -X POST -H "Authorization: Bearer $SONAR_TOKEN" "https://sonarqube.us/api/projects/create" \
  -d "organization=$SONAR_ORG&project=$key&name=cand-$name&visibility=public" >/dev/null
cat > "$dir/sonar-project.properties" <<EOP
sonar.organization=$SONAR_ORG
sonar.projectKey=$key
sonar.projectName=cand-$name
sonar.sources=.
sonar.exclusions=**/node_modules/**,**/test/**,**/tests/**,**/__tests__/**,**/docs/**,**/dist/**,**/*.min.js,**/vendor/**,**/benchmark/**
EOP
( cd "$dir" && SONAR_REGION=us SONAR_HOST_URL=https://sonarqube.us npx --yes sonarqube-scanner >/tmp/scan-$name.log 2>&1 ) || { echo "$slug SCAN_FAIL (see /tmp/scan-$name.log)"; exit 1; }
sleep 50
curl -sS -H "Authorization: Bearer $SONAR_TOKEN" "https://sonarqube.us/api/issues/search?componentKeys=$key&resolved=false&types=BUG,VULNERABILITY&ps=500" |
  python3 -I -c "
import json,sys
d=json.load(sys.stdin)
from collections import Counter
c=Counter(i['rule'] for i in d.get('issues',[]))
print('$slug','bugs+vulns=',d.get('total'),dict(c.most_common(5)))"
