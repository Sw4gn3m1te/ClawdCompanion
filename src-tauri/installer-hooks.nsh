; Always removes a previous install before copying files, even if the user skipped
; Tauri's optional "uninstall before installing" page. Settings in %APPDATA% are kept
; (the uninstaller only deletes them with /DELETEAPPDATA).
!macro NSIS_HOOK_PREINSTALL
  ReadRegStr $R0 SHCTX "${UNINSTKEY}" "UninstallString"
  ReadRegStr $R1 SHCTX "${MANUPRODUCTKEY}" ""
  ${If} $R0 != ""
  ${AndIf} $R1 != ""
    ExecWait '$R0 /S _?=$R1'
    Delete "$R1\uninstall.exe"
  ${EndIf}
!macroend
