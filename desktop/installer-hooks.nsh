!macro NSIS_HOOK_PREINSTALL
  RMDir /r "$INSTDIR\app\dist-desktop"
!macroend
