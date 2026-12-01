#!/bin/zsh
# AI Office 터미널 AI(Claude) 열기 — macOS. 더블클릭하거나 대시보드의 "터미널 AI" 버튼으로 연다.
# 프로그램 폴더(이 파일의 상위 폴더)에서 claude를 실행한다. 바탕화면 링크로 열어도 원래 위치를 따라간다.
cd "${0:A:h}/.." || exit 1
# 터미널에 현재 폴더를 알린다(OSC 7, macOS /etc/zshrc_Apple_Terminal과 같은 인코딩).
# 그래서 이 창에서 ⌘T로 연 새 탭도 프로그램 폴더에서 시작한다(터미널 기본 설정 "새 탭: 같은 작업 디렉터리").
() {
  local url_path='' i ch hexch LC_CTYPE=C LC_COLLATE=C LC_ALL= LANG=
  for ((i = 1; i <= ${#PWD}; ++i)); do
    ch="$PWD[i]"
    if [[ "$ch" =~ [/._~A-Za-z0-9-] ]]; then url_path+="$ch"; else printf -v hexch "%02X" "'$ch"; url_path+="%$hexch"; fi
  done
  printf '\e]7;%s\a' "file://$HOST$url_path"
}
if command -v claude >/dev/null 2>&1; then
  claude
else
  echo "claude를 찾지 못했습니다. GUIDE.html 3장(처음 한 번만: 설치하기)대로 설치하고 PATH를 등록한 뒤 다시 열어 주세요."
fi
# claude를 끝내도 창을 닫지 않고 이 폴더의 터미널로 남는다(claude를 다시 입력하면 새 대화).
exec "${SHELL:-/bin/zsh}" -l
