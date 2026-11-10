on run
    set bundlePath to POSIX path of (path to me)
    set realPath to do shell script "p=" & quoted form of bundlePath & "; while [ -L \"$p\" ]; do d=$(dirname \"$p\"); p=$(readlink \"$p\"); [[ $p != /* ]] && p=\"$d/$p\"; done; dirname \"$p\""
    try
        do shell script quoted form of (realPath & "/.venv/bin/python3") & " " & quoted form of (realPath & "/scripts/launcher.py") & " start"
    on error messageText
        display dialog messageText with title "Turkify" buttons {"OK"} default button "OK" with icon caution
    end try
end run
