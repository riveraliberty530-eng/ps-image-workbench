Option Explicit
Dim args, files, shell, root, node, helper, ticket, pattern, quote
Set args = WScript.Arguments
If args.Count <> 1 Then WScript.Quit 2
ticket = args(0)
Set pattern = New RegExp
pattern.Pattern = "^[0-9a-f]{32}$"
If Not pattern.Test(ticket) Then WScript.Quit 2
Set files = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
root = files.BuildPath(shell.ExpandEnvironmentStrings("%LOCALAPPDATA%"), "Programs\PSWB ImagePanel")
node = files.BuildPath(root, "runtime\node.exe")
helper = files.BuildPath(root, "start-service.mjs")
If Not files.FileExists(node) Or Not files.FileExists(helper) Then WScript.Quit 3
quote = Chr(34)
shell.CurrentDirectory = root
shell.Run quote & node & quote & " " & quote & helper & quote & " " & ticket, 0, False
