!macro NSIS_HOOK_PREINSTALL
  ; Remove only the generated UI bundle of a previous Turkify install.
  ; A user-selected folder without the install markers is never touched, and
  ; a junction/reparse point is never followed.
  IfFileExists "$INSTDIR\app\dist-desktop" 0 turkify_preinstall_done
  IfFileExists "$INSTDIR\app\package.json" 0 turkify_preinstall_done
  IfFileExists "$INSTDIR\turkify-version.json" turkify_preinstall_markers_ok
  IfFileExists "$INSTDIR\Launcher.bat" turkify_preinstall_markers_ok
  IfFileExists "$INSTDIR\Launcher.sh" turkify_preinstall_markers_ok
  IfFileExists "$INSTDIR\Launcher.command" turkify_preinstall_markers_ok
  IfFileExists "$INSTDIR\Turkify.exe" turkify_preinstall_markers_ok
  Goto turkify_preinstall_done

turkify_preinstall_markers_ok:
  GetFileAttributes "$INSTDIR\app\dist-desktop" $0
  IfErrors turkify_preinstall_done
  IntOp $1 $0 & 0x10
  IntCmp $1 0x10 turkify_preinstall_is_dir turkify_preinstall_done

turkify_preinstall_is_dir:
  IntOp $1 $0 & 0x400
  IntCmp $1 0 turkify_preinstall_remove turkify_preinstall_done

turkify_preinstall_remove:
  ClearErrors
  RMDir /r "$INSTDIR\app\dist-desktop"
  IfErrors turkify_preinstall_failed turkify_preinstall_done

turkify_preinstall_failed:
  MessageBox MB_ICONSTOP|MB_OK "Turkify could not remove the old interface files. Close Turkify and try again."
  SetErrorLevel 1
  Abort

turkify_preinstall_done:
!macroend