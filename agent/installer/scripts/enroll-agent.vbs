' Deferred custom action for the EnrollAgent CustomAction in breeze.wxs.
'
' Runs breeze-agent.exe enroll with the enrollment key/secret delivered via
' that child process's OWN environment block instead of its command line.
' A deferred EXE-type CustomAction has no way to do this — ExeCommand is the
' literal argv MSI hands the OS, full stop — which is why this is a script
' CA instead: WScript.Shell lets a script set environment entries for a
' process it then launches with Exec, and those entries never show up in
' the child's own command line the way argv does (readable by any local
' account via Get-CimInstance Win32_Process | Select CommandLine).
' breeze-agent.exe already prefers BREEZE_AGENT_ENROLLMENT_KEY /
' BREEZE_AGENT_ENROLLMENT_SECRET from its environment over a positional
' argument (resolveEnrollmentKey, internal/agentapp/main.go) — the
' Linux/macOS install scripts use the identical mechanism.
'
' Do not try to read these values via an ExeCommand's "[CustomActionData]"
' token instead of this script approach: see the comment on the
' BootstrapEnroll CustomAction in breeze.wxs for why that formats to an
' empty string for a deferred EXE CA and silently broke every enrollment
' once already. Only DLL/script CAs can read CustomActionData — that
' constraint is exactly why this needs to be a script CA to avoid putting
' the secret on the child's command line at all.
'
' CustomActionData is exePath|key|server|secret (Set_EnrollAgent). The
' program comes FIRST: it is the installed agent's path ([#filBreezeAgentExe]),
' which cannot contain "|" (not allowed in a Windows path), so it is always
' the first field whatever the other values hold. The data must have exactly
' four fields; a "|" inside any value makes more, and the script stops
' instead of guessing which field is which. The installer's launch
' conditions refuse "|" and double quotes in these properties, and a
' SERVER_URL that is not an http(s) URL, before any deferred action runs;
' this script repeats those checks rather than rely on them.
'
' Errors name the problem, never a value: the key and secret must not reach
' the MSI log.

Function TrimPadding(value)
    ' Strip the padding a pre-configured package may carry: spaces, tabs,
    ' CR, LF and NUL. The agent trims its inputs too (trimEnrollInputs uses
    ' strings.TrimSpace, which removes the whitespace but not NUL).
    Dim v
    v = value
    Do While Len(v) > 0
        If InStr(" " & vbTab & vbCr & vbLf & Chr(0), Left(v, 1)) > 0 Then
            v = Mid(v, 2)
        ElseIf InStr(" " & vbTab & vbCr & vbLf & Chr(0), Right(v, 1)) > 0 Then
            v = Left(v, Len(v) - 1)
        Else
            Exit Do
        End If
    Loop
    TrimPadding = v
End Function

Function HasRefusedChar(value)
    HasRefusedChar = (InStr(value, "|") > 0) Or (InStr(value, Chr(34)) > 0)
End Function

' True for an http:// or https:// URL with a non-empty host and no
' whitespace or control characters. value must already be trimmed.
Function IsHttpUrlWithHost(value)
    Dim rest, i, code, authority, cut, hostPort, host
    IsHttpUrlWithHost = False
    If LCase(Left(value, 8)) = "https://" Then
        rest = Mid(value, 9)
    ElseIf LCase(Left(value, 7)) = "http://" Then
        rest = Mid(value, 8)
    Else
        Exit Function
    End If
    For i = 1 To Len(value)
        code = AscW(Mid(value, i, 1))
        If code < 0 Then code = code + 65536 ' AscW is signed above U+7FFF
        If code <= 32 Or code = 127 Then Exit Function
    Next
    authority = rest
    For Each cut In Array("/", "?", "#", "\")
        If InStr(authority, cut) > 0 Then authority = Left(authority, InStr(authority, cut) - 1)
    Next
    hostPort = authority
    If InStrRev(hostPort, "@") > 0 Then hostPort = Mid(hostPort, InStrRev(hostPort, "@") + 1)
    If Left(hostPort, 1) = "[" Then
        If InStr(hostPort, "]") < 3 Then Exit Function
        host = Mid(hostPort, 2, InStr(hostPort, "]") - 2)
    ElseIf InStr(hostPort, ":") > 0 Then
        host = Left(hostPort, InStr(hostPort, ":") - 1)
    Else
        host = hostPort
    End If
    IsHttpUrlWithHost = (Len(host) > 0)
End Function

' True for an absolute path (drive or UNC) whose file name is breeze-agent.exe.
Function IsAgentProgramPath(value)
    Dim lower
    lower = LCase(value)
    IsAgentProgramPath = False
    If HasRefusedChar(value) Then Exit Function
    If Right(lower, Len("\breeze-agent.exe")) <> "\breeze-agent.exe" Then Exit Function
    If Mid(value, 2, 2) = ":\" Or Left(value, 2) = "\\" Then IsAgentProgramPath = True
End Function

Sub Refuse(message)
    Err.Raise vbObjectError + 1, "EnrollAgent", message
End Sub

Dim data, parts, agentKey, serverUrl, agentSecret, agentExe
data = Session.Property("CustomActionData")
parts = Split(data, "|")
If UBound(parts) <> 3 Then
    Refuse "enrollment data must have exactly four fields (program|key|server|secret); ENROLLMENT_KEY, SERVER_URL and ENROLLMENT_SECRET must not contain the '|' character"
End If
agentExe = parts(0)
agentKey = parts(1)
serverUrl = TrimPadding(parts(2))
agentSecret = parts(3)

If Not IsAgentProgramPath(agentExe) Then
    Refuse "enrollment data does not name the installed breeze-agent.exe"
End If
If Len(TrimPadding(agentKey)) = 0 Then
    Refuse "ENROLLMENT_KEY is empty"
End If
If HasRefusedChar(agentKey) Then
    Refuse "ENROLLMENT_KEY must not contain a double quote or the '|' character"
End If
If HasRefusedChar(agentSecret) Then
    Refuse "ENROLLMENT_SECRET must not contain a double quote or the '|' character"
End If
' "%" would be expanded by Run (see below); a trailing "\" would escape the
' closing quote around the URL on the agent's command line.
If InStr(serverUrl, "%") > 0 Or InStr(serverUrl, "\") > 0 Then
    Refuse "SERVER_URL must not contain the '%' or '\' character"
End If
If HasRefusedChar(serverUrl) Or Not IsHttpUrlWithHost(serverUrl) Then
    Refuse "SERVER_URL must be an http:// or https:// URL with a host, without spaces, double quotes or the '|' character"
End If

Dim shell, cmd, exitCode
Set shell = CreateObject("WScript.Shell")
shell.Environment("Process")("BREEZE_AGENT_ENROLLMENT_KEY") = agentKey
shell.Environment("Process")("BREEZE_AGENT_ENROLLMENT_SECRET") = agentSecret

' Run (not Exec) — this waits synchronously and returns the exit code
' directly, with no polling loop. Exec's async model needs WScript.Sleep to
' poll for completion, but the global WScript object is not available in an
' MSI-hosted script custom action (only the WshShell object this script
' already created via CreateObject is); Run avoids that entirely.
cmd = Chr(34) & agentExe & Chr(34) & " enroll --server " & Chr(34) & serverUrl & Chr(34) & " --quiet"
' Run expands %NAME% references in the command line it is given, after the
' checks above, so a "%" there could change the program or add the key to
' the URL. The key and secret are not on it: they are set in the
' environment above, which Run does not expand.
If InStr(cmd, "%") > 0 Then
    Refuse "the agent's command line must not contain the '%' character; check the install folder and SERVER_URL"
End If
exitCode = shell.Run(cmd, 0, True)

If exitCode <> 0 Then
    Err.Raise vbObjectError + 1, "EnrollAgent", "breeze-agent.exe enroll exited with code " & exitCode
End If
