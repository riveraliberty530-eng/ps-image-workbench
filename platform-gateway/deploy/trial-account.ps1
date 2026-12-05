$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Security
if ($env:PSWB_TRIAL_USER -notmatch '^wd\.[a-z0-9][a-z0-9-]{1,25}$') { throw 'Set PSWB_TRIAL_USER to the local trial account name.' }
$cfg=Join-Path $env:LOCALAPPDATA "PSWB-ImagePanel\platform-access\$($env:PSWB_TRIAL_USER).json"
$account=[IO.File]::ReadAllText($cfg)|ConvertFrom-Json
$form=New-Object Windows.Forms.Form
$form.Text='图像工作台 · 平台试用账号'
$form.ClientSize=New-Object Drawing.Size(410,150)
$form.StartPosition='CenterScreen'
$form.FormBorderStyle='FixedDialog'
$form.MaximizeBox=$false
$label=New-Object Windows.Forms.Label
$label.SetBounds(18,17,375,56)
$label.Text="工作台登录名    $($account.username)\n密码保存在当前 Windows 用户的凭据保护中。".Replace('\n',[Environment]::NewLine)
$copy=New-Object Windows.Forms.Button
$copy.SetBounds(18,80,155,35)
$copy.Text='复制工作台密码'
$copy.Add_Click({
  $buffer=[Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($account.secret),$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)
  try{[Windows.Forms.Clipboard]::SetText([Text.Encoding]::UTF8.GetString($buffer));$copy.Text='密码已复制'}
  finally{[Array]::Clear($buffer,0,$buffer.Length)}
})
$form.Controls.Add($label)
$form.Controls.Add($copy)
[void]$form.ShowDialog()
