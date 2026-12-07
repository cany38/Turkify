!include "FileFunc.nsh"

!macro NSIS_HOOK_PREINSTALL
  ; Remove only the generated UI bundle of a previous Turkify install.
  ; A user-selected folder without the install markers is never touched.
  IfFileExists "$INSTDIR\app\dist-desktop" 0 turkify_preinstall_done
  IfFileExists "$INSTDIR\app\package.json" 0 turkify_preinstall_done
  IfFileExists "$INSTDIR\turkify-version.json" turkify_preinstall_markers_ok
  IfFileExists "$INSTDIR\Launcher.bat" turkify_preinstall_markers_ok
  IfFileExists "$INSTDIR\Launcher.sh" turkify_preinstall_markers_ok
  IfFileExists "$INSTDIR\Launcher.command" turkify_preinstall_markers_ok
  IfFileExists "$INSTDIR\Turkify.exe" turkify_preinstall_markers_ok
  Goto turkify_preinstall_done

turkify_preinstall_markers_ok:
  ; Only directories are candidates. The FileFunc macro returns 1 when the
  ; requested attribute is present and 0 otherwise.
  ${GetFileAttributes} "$INSTDIR\app\dist-desktop" "DIRECTORY" $0
  IfErrors turkify_preinstall_done
  StrCmp $0 1 turkify_preinstall_is_dir turkify_preinstall_done

turkify_preinstall_is_dir:
  ; Move the old bundle aside first. A junction/reparse point is removed as a
  ; link by the non-recursive RMDir below, so a recursive delete can never
  ; walk into the user's target folder. A real non-empty directory falls
  ; through to RMDir /r.
  GetTempFileName $1 "$INSTDIR\app"
  IfErrors turkify_preinstall_failed
  Delete "$1"
  ClearErrors
  Rename "$INSTDIR\app\dist-desktop" "$1"
  IfErrors turkify_preinstall_failed
  ClearErrors
  RMDir "$1"
  IfFileExists "$1" 0 turkify_preinstall_done
  RMDir /r "$1"
  IfErrors turkify_preinstall_failed turkify_preinstall_done

turkify_preinstall_failed:
  MessageBox MB_ICONSTOP|MB_OK "Turkify could not remove the old interface files. Close Turkify and try again."
  SetErrorLevel 1
  Abort

turkify_preinstall_done:
!macroend