# Return1990 Save Editor 인계 문서

## 프로젝트 개요

Windows용 로컬 세이브 에디터입니다. 저장 데이터는 현재 PC의 Return1990 앱 데이터(LevelDB)에서 읽고 씁니다. 별도 설치가 필요 없도록 실행용 배포 ZIP에는 Node.js 런타임과 의존 모듈을 포함합니다.

## 실행 및 배포

- GitHub 저장소: https://github.com/bada-ya/Return1990-save-editor
- 실행용 다운로드: https://github.com/bada-ya/Return1990-save-editor/releases/download/v1.0.3/Return1990-save-editor-Windows-v1.0.3.zip
- ZIP 압축을 푼 뒤 `start-editor.bat`을 실행합니다.
- 저장소의 `Code > Download ZIP`에는 Node.js 런타임이 포함되지 않습니다. 일반 사용자에게는 Releases의 Windows ZIP을 안내합니다.
- 배포 ZIP에는 `public/`, `runtime/`, `node_modules/`, `server.js`, `README.txt`, 실행 배치 파일과 패키지 메타데이터를 넣습니다. `config.json`, `backups/`는 개인 설정과 사용자 데이터를 포함할 수 있어 배포하지 않습니다.

## 게임 폴더 찾기

- 우선 에디터 설정에 기억된 경로와 에디터 인접 폴더를 확인합니다.
- Steam 설치 경로는 환경 변수와 Windows 레지스트리에서 찾고, 각 Steam 라이브러리의 `libraryfolders.vdf`도 확인합니다.
- 자동 검색이 실패하면 `게임 폴더 선택`으로 `Return1990.exe`와 `resources/app.asar`가 있는 폴더를 고릅니다.
- 선택 창은 PowerShell STA의 Windows Forms 대화상자로 띄우며, 투명한 최상위 소유 창을 사용해 최소화된 서버 뒤에 가려지는 문제를 줄입니다. 60초 제한이 있습니다.
- 선택한 경로는 `config.json`에 저장됩니다.

## 오프라인 슬롯 패치

- 게임 UI의 슬롯 보관·교체 코드를 수정해 네트워크 없이 진행을 이 PC의 Local Storage에 보관합니다. 기존 서버 슬롯은 서버 연결이 필요합니다.
- 슬롯 목록에서 월 정보는 `S.MONTHS[state.i]` 형식의 문자열로 만듭니다. 숫자 월 인덱스를 저장하면 게임 UI의 문자열 처리에서 `split is not a function` 오류가 났습니다.
- `offlineSlotsNeedsUpdate`는 이전 패치의 숫자 월 필드와 과거 버튼·함수 코드를 감지합니다. 구버전 패치가 있으면 `업데이트 필요`를 표시하고 재적용하도록 합니다.
- 패치 적용 API는 필요한 업데이트가 모두 끝난 경우에만 적용 완료를 반환합니다. 패치 버튼 상태는 다시 조회한 상태값을 기준으로 표시됩니다.
- 패치 전 `resources/app.asar`를 에디터의 `backups/game-patch/`에 백업합니다. 오프라인 슬롯 데이터는 앱 저장소(LevelDB)에 있으므로 슬롯 수정 전 게임을 종료하고 저장 폴더도 백업합니다.

## EP68·EP75 증거 안내 패치

- `storyEvidenceHints` 패치는 EP68·EP75의 버블 결말 선택지에 증거 획득 안내를 붙입니다.
- 한지훈 장학금 또는 컴퓨터실 선택은 그 자체로 증거를 주지 않습니다. 이 경로를 선택하면 EP68에서 한지훈에게 노아 쪽을 권하는 선택지가 열리고, 그 선택에서 증거 1개를 얻습니다.
- EP75에서 노아에게 맞서는 선택도 증거 1개를 얻습니다. 두 증거가 있어야 EP76의 폭로 선택지가 열립니다.
- 네 선택지의 문구만 바꾸며 게임 규칙이나 증거 조건은 변경하지 않습니다. 원본 복구도 지원합니다.
- 적용 전에 현재 `app.asar`를 `backups/game-patch/`에 백업합니다.

## 폴더 선택 및 패치 변경 관련 파일

- `server.js`: 저장 데이터 처리, 게임 설치 탐색, 폴더 선택, `app.asar` 상태 확인·패치·백업
- `public/index.html`: 브라우저 편집기 UI와 API 호출
- `README.md`: GitHub 저장소 상단 다운로드 링크와 간단 안내
- `README.txt`: 배포 ZIP에 포함되는 사용 설명
- `HANDOFF.md`: 본 인계 문서
- `.gitignore`: 개인 설정, 백업, 게임 파일, 의존 모듈 제외

## 배포 점검 메모

- 새 실행 ZIP은 `Return1990-save-editor-Windows-v1.0.3.zip` 이름으로 GitHub Release `v1.0.3`에 첨부합니다.
- README 다운로드 주소는 Release 태그와 자산 이름이 정확히 일치해야 합니다.
- 게임 실행 중에는 `app.asar` 패치를 적용할 수 없습니다. 게임을 완전히 종료한 뒤 에디터에서 패치 상태를 새로고침하고 적용합니다.
- 현재 변경은 코드·상태 판정·배포 구성 수준에서 반영되었습니다. 실제 게임에서 슬롯 저장 및 교체를 확인하는 절차는 릴리스 후 수동 검증이 필요합니다.
