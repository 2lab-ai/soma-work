# Rollback: `/z` command surface

이 문서는 현재 `/z` 명령 surface에 장애가 생겼을 때의 운영 복구 절차를 정의한다. 런타임에서 이전 slash handler를 다시 여는 환경 변수나 단계 선택기는 없다.

**사전 참고**
- 관련 스펙: `docs/current/spec/z-command-master-spec.md` §12
- 스냅샷 파일: `docs/archive/manifests/slack-app-manifest.prev.json`
- 스크립트: `scripts/slack-manifest-rollback.sh`

## 1. 코드 revert + 재배포

`/z` dispatch 자체가 깨져 명령이 작동하지 않거나 프로세스가 crash 하는 경우에만 문제를 일으킨 커밋을 revert한다.

```bash
git log --oneline --merges main | grep '/z\|command surface'
git revert -m 1 <MERGE_COMMIT>
git push origin main:deploy/dev
git push origin main:deploy/prod
```

코드 revert는 배포된 코드만 되돌린다. Slack 앱 매니페스트는 별도 절차가 끝날 때까지 현재 설정을 유지한다.

## 2. Slack 앱 매니페스트 롤백

Slack 앱에 등록된 slash command 정의까지 되돌려야 하는 경우에만 실행한다.

```bash
bash scripts/slack-manifest-rollback.sh --dry-run
bash scripts/slack-manifest-rollback.sh
```

스크립트가 만든 `infra/slack/slack-app-manifest.json`을 Slack API 콘솔에 업로드한다.

`https://api.slack.com/apps` → 앱 선택 → App Manifest → 붙여넣기 → Save

Dev와 Prod가 별도 앱이면 각각 업로드한다. 복원 전후의 manifest diff를 검토하고 결과를 커밋한다.

```bash
git add infra/slack/slack-app-manifest.json
git commit -m "rollback(slack): restore previous manifest"
git push
```

## 확인 체크리스트

- [ ] 배포된 코드에서 `/z help`가 응답하는가
- [ ] 대표 topic 명령이 정상 dispatch 되는가
- [ ] `/soma`, `/session`, `/new`는 현재 정책대로 `/z` 안내만 반환하는가
- [ ] Dev와 Prod 양쪽의 Slack 앱 manifest를 확인했는가
- [ ] 운영 로그에 `CommandRouter` 오류가 없는가

매니페스트 업로드는 Slack UI 조작이 필요한 운영자 작업이다. 코드 복구와 매니페스트 복구는 독립적으로 수행한다.
