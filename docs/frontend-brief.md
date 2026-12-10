# 프론트엔드 개편 브리프 (AI·SW창의융합 경진대회 예선용)

담당: 최태해 · 작업 범위: `web/` 폴더(index.html, app.js, style.css)만 · 마감: **16:00 1차, 16:30 최종** (이후 시연 영상 녹화)

이 문서는 Claude에게 그대로 넘겨도 되도록 썼습니다. **구조와 제약만 정하고, 디자인은 자유**입니다.

---

## 1. 왜 바꾸나
지금 화면은 흰 카드가 세로로 쌓인 '설정 화면' 같아서, 이 서비스의 핵심인
**"문서의 어디가 문제이고, 받는 사람마다 어떻게 처리되는가"** 가 한눈에 안 보인다.
예선은 서면 심사라 **캡처와 시연 영상의 완성도**가 점수(완성도 40%)에 직결된다.

## 2. 정해진 구조 (이것만 지키면 나머지는 자유)
**문서 검토 작업 공간** — 교정·검토 도구처럼 문서를 가운데 두는 화면.

| 영역 | 들어갈 것 |
|---|---|
| 왼쪽 | 받는 사람 선택. 부서별로 묶은 조직도 형태. 취급자·외부(협력사) 표시 |
| 가운데 (핵심) | 파일을 올리면 **원문 미리보기 + 민감정보 형광 표시**(유형별 색 구분). 표시에 마우스를 올리거나 누르면 유형·조치·근거 조항 표시 |
| 오른쪽 | 수신자별 판정 목록(원본 허용 / 마스킹본 / 차단) + 펼치면 AI 설명·근거 조항·마스킹본 미리보기. 아래에 전송 버튼 |
| 받는 쪽 | 받은 파일을 **검증 영수증**처럼: 서버 서명 · 파일 해시 · 수신자 · 만료 4칸 체크 + 다운로드 |
| 파일 올리기 | 넓은 드래그 앤 드롭 영역 + 지원 형식 표시 (TXT · DOCX · **HWPX** · PDF · 스캔 PDF · PNG/JPG) |
| 관리자(표준혁) | 감사 로그·성능 측정은 기존 기능 유지, 배치만 정리 |

- 시연 화면: **1920×1080에서 스크롤 없이 한 화면**에 검사 결과가 다 보이게
- 보내는 쪽·받는 쪽 두 창을 나란히 띄워 시연하므로, **창 너비 960px**에서도 깨지지 않게

## 3. 디자인 진행 방식 ('AI 티' 피하기)
1. Claude Code의 **frontend-design 스킬**을 켜고 시작
2. 실제 업무 도구 1~2개(문서 검토·교정 도구, 보안 관리 콘솔 등) 화면을 레퍼런스로 골라 Claude에게 보여 주기
3. **색·글꼴·간격 규칙을 먼저 정하고** 화면 구현 (CSS 변수로)
4. 금지: 그라데이션, 이모지 아이콘, 모든 걸 둥근 카드에 담기, 의미 없는 그림자

## 4. 기술 제약
- **빌드 없는 순수 HTML/JS/CSS** 유지 (서버가 `web/`을 그대로 제공). 프레임워크·npm 금지
- 외부 리소스는 글꼴 정도만 (예: Pretendard CDN). 사내 폐쇄망 서비스 콘셉트라 최소화
- **app.js의 동작 로직은 유지하고 화면 그리는 부분만 바꾸기.** 특히 아래는 건드리지 말 것
  - `api()`, 로그인·세션, `doJudge()`/`doSend()`의 API 호출 흐름
  - WebRTC(`newPeer`, `sendP2P`, `onOffer`, `flushIce`), WebSocket(`connectWS`), 중계(`sendRelay`)
  - 수신 검증 `verifyAndShow()`의 검증 로직 (표시 방식만 변경 가능)
- 사용자가 넣은 글자는 반드시 `esc()`로 이스케이프 (XSS 방지)

## 5. 쓸 수 있는 데이터 (`POST /api/judge` 응답)
```jsonc
{
  "filename": "sample1_인사기록카드.docx",
  "readable": true, "reason": "",            // false면 '확인 불가' → 전원 차단
  "kind": "docx", "ocr_confidence": null,
  "text": "신규 입사자 인사기록카드 …",        // ★ 새로 추가: 원문 (최대 5만 자)
  "text_truncated": false,
  "entities": [                               // 탐지된 민감정보. start/end는 text 기준 위치 → 형광 표시에 사용
    {"category": "UNIQUE_ID", "type": "RRN", "text": "980417-2153824", "start": 61, "end": 75}
  ],
  "llm": {"model": "gpt-5-mini", "candidates": 2},
  "judge_id": "…",
  "decisions": [{
    "recipient": {"id": "u06", "name": "길하람", "dept": "영업팀", "title": "사원"},
    "recipient_class": "SAME_DEPT",           // PRIVILEGED / SAME_DEPT / INTERNAL / EXTERNAL
    "action": "MASK",                         // ALLOW / MASK / BLOCK
    "mask_categories": ["FINANCIAL", "UNIQUE_ID"],
    "reasons": [{"category": "UNIQUE_ID", "count": 1, "action": "MASK", "clause": "3-2", "clause_text": "…조항 문장…"}],
    "masked_preview": "…",                    // MASK일 때만
    "causes": [{"category": "…", "action": "MASK", "clause": "3-2", "before": "…", "hit": "…", "after": "…"}],
    "explanation": {"text": "…", "source": "template"}   // 처음엔 기본 설명
  }]
}
```
- `GET /api/explain/{judge_id}` → 수신자 id별 AI 설명 (`explanation.text`, `source`, `seconds`, `model`). 검사 직후 따로 불러와 기본 설명을 교체
- 정보 유형(category): `UNIQUE_ID` 고유식별 · `FINANCIAL` 금융 · `CONTACT` 연락처 · `SENSITIVE` 민감(건강 등 문장) · `UNREADABLE` 확인 불가
- 취급자·외부 여부는 `GET /api/people`의 `privileged`·`external` 필드 (왼쪽 조직도에 사용)
- 필드가 헷갈리면 실제 응답을 한 번 찍어 보고 맞출 것 (`console.log`)

## 6. 반영된 백엔드 변경 (main에 있음 → ui-v2에 `git merge main`으로 가져오기)
- **HWPX 업로드 지원**: 파일 선택 `accept`에 `.hwpx` 추가됨. 시연 샘플 `docs/user-test/samples/sample4_인사기록카드.hwpx`
- **마스킹본을 원본 형식으로 전송**: DOCX → `.masked.docx`, HWPX → `.masked.hwpx` (그 밖은 `.masked.txt`)
  - `/api/transfer` 응답의 MASK 항목에 `payload_b64`(원본 형식) 또는 `payload_text`(.txt) 중 하나가 옴
  - `app.js`의 `doSend()` 안 `const bytes = …` 한 줄이 이미 둘 다 처리하도록 바뀌어 있음 → **이 줄은 그대로 둘 것**
  - 받는 쪽 파일 이름은 `claims.file`을 그대로 쓰면 됨

## 7. 작업 방법
```bash
git checkout -b ui-v2                      # 이 브랜치에서 작업 (main은 Render에 자동 배포됨)
pip install -r requirements.txt
echo "DEMO_PASSWORD=1234" > .env           # 로컬 로그인용. AI 키가 없으면 정규식 탐지만 동작 (화면 작업엔 충분)
uvicorn backend.app.main:app --reload      # http://localhost:8000
```
- 시연 샘플: `docs/user-test/samples/` (sample1 인사기록카드 · sample2 주간회의록)
- 보내는 쪽 = 변시우(영업팀), 받는 쪽 = 탁운재(개발팀), 탭마다 다른 직원으로 로그인 가능
- 끝나면 `ui-v2` 브랜치 push → PR → 주시호가 확인 후 병합·배포
