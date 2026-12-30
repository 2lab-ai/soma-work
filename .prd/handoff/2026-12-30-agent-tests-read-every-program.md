# 에이전트 시험이 다른 프로그램 때문에 실패하지 않게 한다

## 왜
`packages/soma-agent`의 시험 26개는 진짜 표시 검색(`markedProcesses`)을 쓴다. 이 검색은 같은 사용자의 모든 프로세스를 읽는다. 시험이 도는 동안 환경을 숨기는 다른 프로그램(브라우저의 오류 보고 도구, 업데이트 도구)이 부모 없이 뜨면 검색이 "다 읽지 못했다"로 끝나고, 턴이 끝났다는 확인(`cleared: true`)이 나오지 않아 시험이 실패한다. 제품은 맞게 동작한 것이고 시험이 컴퓨터의 상태에 기대는 것이 문제다.

## 어디서 발견했나
`packages/remote-node`의 `node-executor.test.ts`에서 같은 원인의 실패가 두 번 났다. #1734가 하나를, #1752가 나머지 8개를 고쳤다. 에이전트 시험에서는 아직 실제 실패를 보지 못했다.

## 확인한 사실
- `markedProcesses`가 늘 `ProcessListError`를 던지게 바꾸고 `cleared: true`를 기대하는 시험 파일을 모두 돌리면, 에이전트 쪽에서 26개가 실패한다: `agent.test.ts` 6, `agent.turns.test.ts` 9, `agent.processes.test.ts` 6, `agent.mirror.test.ts` 2, `cli.test.ts` 2, `agent.real-cli.test.ts` 1.
- 검색이 불완전해지는 조건은 `packages/remote-node/src/process-tree.ts`의 `classifyEnvironmentScan`에 있다: 턴이 시작된 뒤에 뜨고, 부모가 1번이고, 애플 프로그램도 서명된 앱도 아닌 것.
- 에이전트는 검색을 바꿔 끼울 자리를 이미 갖고 있다: `packages/soma-agent/src/agent.ts`의 `processes.findMarked`. `cli.test.ts`와 `agent.real-cli.test.ts`는 별도 프로세스라 이 자리를 쓰지 못한다.

## 할 일
- 에이전트 시험이 함께 쓰는 시작 도우미에서 기본 검색을 바꾼다: 진짜 검색을 하되 `IncompleteScanError`면 그 안의 찾은 목록을 돌려준다. 표시가 있는 프로세스를 찾는 것은 계속 진짜로 시험된다.
- 검색이 불완전할 때를 시험하는 것은 지금처럼 따로 끼운다.

## 끝난 것으로 볼 기준
- 환경을 읽을 수 없는 부모 없는 프로세스를 1초에 몇 개씩 띄우면서 에이전트 시험을 돌려도 통과한다.

## 지금 하지 않은 이유
메모리와 속도를 고치는 작업의 범위 밖이고, 실제 실패가 아직 없다.
