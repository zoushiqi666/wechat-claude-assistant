param($video,$out)
# Take 6 pictures from a video with Windows built-in components. Prints the length in seconds.
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null=[Windows.Storage.StorageFile,Windows.Storage,ContentType=WindowsRuntime]
$null=[Windows.Media.Editing.MediaClip,Windows.Media.Editing,ContentType=WindowsRuntime]
$null=[Windows.Graphics.Imaging.BitmapDecoder,Windows.Graphics,ContentType=WindowsRuntime]
$as=[System.WindowsRuntimeSystemExtensions].GetMethods()|?{$_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'}|select -First 1
function W($op,$t){$k=$as.MakeGenericMethod($t).Invoke($null,@($op));$k.Wait();$k.Result}
$f=W ([Windows.Storage.StorageFile]::GetFileFromPathAsync($video)) ([Windows.Storage.StorageFile])
$clip=W ([Windows.Media.Editing.MediaClip]::CreateFromFileAsync($f)) ([Windows.Media.Editing.MediaClip])
$c=New-Object Windows.Media.Editing.MediaComposition;[Collections.Generic.ICollection[Windows.Media.Editing.MediaClip]].GetMethod('Add').Invoke($c.Clips,@($clip))
$p=$clip.GetVideoEncodingProperties();$d=$clip.OriginalDuration.TotalSeconds
$h=[int](720*$p.Height/$p.Width)
0..5|%{$s=W ($c.GetThumbnailAsync([TimeSpan]::FromSeconds($d*($_+0.5)/6),720,$h,'NearestFrame')) ([Windows.Graphics.Imaging.ImageStream])
$r=[System.IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($s);$w=[IO.File]::Create("$out-$($_+1).jpg");$r.CopyTo($w);$w.Close()}
[math]::Round($d)
