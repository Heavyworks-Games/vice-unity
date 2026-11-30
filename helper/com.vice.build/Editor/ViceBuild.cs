// Vice Build Helper (com.vice.build) - installed into this project by the "Unity" module of
// Vice Terminal. It only runs when Vice starts Unity with
//   -executeMethod Vice.Build.ViceBuild.Run -viceTarget Win64 -viceOutput <folder> ...
// and does nothing inside the normal Editor. Safe to delete: remove Packages/com.vice.build.
//
// Compatible with Unity 2021.3+ and Unity 6 (Build Profiles are used only on Unity 6).

using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Text;
using UnityEditor;
using UnityEditor.Build.Reporting;
using UnityEngine;

namespace Vice.Build
{
    public static class ViceBuild
    {
        public const string HelperVersion = "0.1.0";
        const string Tag = "[ViceBuild] ";

        sealed class Args
        {
            public string Target;
            public string Output;
            public string Version;
            public bool Development;
            public string Report;
            public string Profile;
        }

        /// <summary>Entry point for -executeMethod. Exits the Editor with 0 on success, 1 otherwise.</summary>
        public static void Run()
        {
            int code = 1;
            try
            {
                code = RunInternal(ParseArgs(Environment.GetCommandLineArgs()));
            }
            catch (Exception e)
            {
                Log("result: Failed (" + e.GetType().Name + ": " + e.Message + ")");
                Debug.LogException(e);
                code = 1;
            }
            if (Application.isBatchMode) EditorApplication.Exit(code);
        }

        static Args ParseArgs(string[] argv)
        {
            var a = new Args();
            for (int i = 0; i < argv.Length; i++)
            {
                string k = argv[i];
                string next = i + 1 < argv.Length ? argv[i + 1] : null;
                switch (k)
                {
                    case "-viceTarget": a.Target = next; i++; break;
                    case "-viceOutput": a.Output = next; i++; break;
                    case "-viceVersion": a.Version = next; i++; break;
                    case "-viceReport": a.Report = next; i++; break;
                    case "-viceProfile": a.Profile = next; i++; break;
                    case "-viceDev": a.Development = true; break;
                }
            }
            return a;
        }

        static void Log(string msg)
        {
            // No stack trace: keeps the log readable and the markers on one line.
            Debug.LogFormat(LogType.Log, LogOption.NoStacktrace, null, "{0}", Tag + msg);
        }

        static BuildTarget ParseTarget(string t)
        {
            switch ((t ?? "").Trim().ToLowerInvariant())
            {
                case "win64": case "windows": case "standalonewindows64": return BuildTarget.StandaloneWindows64;
                case "linux64": case "linux": case "standalonelinux64": return BuildTarget.StandaloneLinux64;
                case "macos": case "osx": case "osxuniversal": case "standaloneosx": return BuildTarget.StandaloneOSX;
                case "android": return BuildTarget.Android;
            }
            throw new ArgumentException("Unknown -viceTarget '" + t + "' (expected Win64, Linux64, macOS or Android).");
        }

        static string SafeFileName(string name)
        {
            if (string.IsNullOrEmpty(name)) return "Game";
            var sb = new StringBuilder();
            foreach (char c in name)
                sb.Append(Array.IndexOf(Path.GetInvalidFileNameChars(), c) >= 0 ? '_' : c);
            string s = sb.ToString().Trim().TrimEnd('.');
            return s.Length == 0 ? "Game" : s;
        }

        static string LocationFor(BuildTarget target, string output)
        {
            string product = SafeFileName(PlayerSettings.productName);
            switch (target)
            {
                case BuildTarget.StandaloneWindows:
                case BuildTarget.StandaloneWindows64: return Path.Combine(output, product + ".exe");
                case BuildTarget.StandaloneLinux64: return Path.Combine(output, product + ".x86_64");
                case BuildTarget.StandaloneOSX: return Path.Combine(output, product + ".app");
                case BuildTarget.Android:
                    return Path.Combine(output, product + (EditorUserBuildSettings.buildAppBundle ? ".aab" : ".apk"));
                default: return Path.Combine(output, product);
            }
        }

        static int RunInternal(Args a)
        {
            if (string.IsNullOrEmpty(a.Output)) throw new ArgumentException("-viceOutput is required.");
            string output = Path.GetFullPath(a.Output);
            string reportPath = !string.IsNullOrEmpty(a.Report)
                ? a.Report
                : output.TrimEnd('\\', '/') + "-vice-report.json";

            BuildTarget target;
            UnityEngine.Object profile = null;

            if (!string.IsNullOrEmpty(a.Profile))
            {
#if UNITY_6000_0_OR_NEWER
                Log("phase: Activating build profile");
                var bp = AssetDatabase.LoadAssetAtPath<UnityEditor.Build.Profile.BuildProfile>(a.Profile);
                if (bp == null) throw new ArgumentException("Build profile not found: " + a.Profile);
                if (UnityEditor.Build.Profile.BuildProfile.GetActiveBuildProfile() != bp)
                    UnityEditor.Build.Profile.BuildProfile.SetActiveBuildProfile(bp);
                profile = bp;
                target = EditorUserBuildSettings.activeBuildTarget;
#else
                throw new ArgumentException("Build profiles need Unity 6 or newer.");
#endif
            }
            else
            {
                target = ParseTarget(a.Target);
                if (EditorUserBuildSettings.activeBuildTarget != target)
                {
                    Log("phase: Switching platform");
                    var group = BuildPipeline.GetBuildTargetGroup(target);
                    if (!EditorUserBuildSettings.SwitchActiveBuildTarget(group, target))
                        throw new InvalidOperationException("Could not switch to " + target + " (is the platform module installed?).");
                }
            }

            if (!string.IsNullOrEmpty(a.Version) && PlayerSettings.bundleVersion != a.Version)
            {
                Log("phase: Setting version " + a.Version);
                PlayerSettings.bundleVersion = a.Version;
                AssetDatabase.SaveAssets();
            }

            Directory.CreateDirectory(output);
            string location = LocationFor(target, output);
            var options = BuildOptions.None;
            if (a.Development) options |= BuildOptions.Development;

            string[] scenes = EditorBuildSettings.scenes.Where(s => s.enabled && !string.IsNullOrEmpty(s.path)).Select(s => s.path).ToArray();

            Log("phase: Building player");
            Log("target: " + target + " location: " + location);
            BuildReport report = null;
            DateTime started = DateTime.UtcNow;

            if (profile != null)
                report = BuildWithProfile(profile, location, options);

            if (report == null)
            {
                if (scenes.Length == 0)
                    throw new InvalidOperationException("No enabled scenes in File > Build Settings (Scene List).");
                var bpo = new BuildPlayerOptions
                {
                    scenes = scenes,
                    locationPathName = location,
                    target = target,
                    targetGroup = BuildPipeline.GetBuildTargetGroup(target),
                    options = options,
                };
                report = BuildPipeline.BuildPlayer(bpo);
            }

            Log("phase: Writing report");
            string json = ReportJson(report, a, target, output, location, scenes, started, profile != null ? a.Profile : null);
            string dir = Path.GetDirectoryName(Path.GetFullPath(reportPath));
            if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
            File.WriteAllText(reportPath, json, new UTF8Encoding(false));

            var result = report.summary.result;
            Log("result: " + result + " size: " + report.summary.totalSize + " errors: " + report.summary.totalErrors);
            return result == BuildResult.Succeeded ? 0 : 1;
        }

        /// <summary>
        /// BuildPipeline.BuildPlayer(BuildPlayerWithProfileOptions) through reflection, so this file
        /// compiles on every Unity 6 minor (and on older versions where the type does not exist).
        /// Returns null when the API is missing; the caller then builds the active profile's platform
        /// with the scenes from EditorBuildSettings.
        /// </summary>
        static BuildReport BuildWithProfile(UnityEngine.Object profile, string location, BuildOptions options)
        {
            Assembly asm = typeof(BuildPipeline).Assembly;
            Type t = asm.GetType("UnityEditor.BuildPlayerWithProfileOptions")
                  ?? asm.GetType("UnityEditor.Build.Profile.BuildPlayerWithProfileOptions");
            if (t == null) return null;
            MethodInfo m = typeof(BuildPipeline).GetMethod("BuildPlayer", BindingFlags.Public | BindingFlags.Static, null, new[] { t }, null);
            if (m == null) return null;
            object boxed = Activator.CreateInstance(t);
            if (!SetMember(boxed, "buildProfile", profile) || !SetMember(boxed, "locationPathName", location)) return null;
            SetMember(boxed, "options", options);
            return m.Invoke(null, new[] { boxed }) as BuildReport;
        }

        static bool SetMember(object boxed, string name, object value)
        {
            Type t = boxed.GetType();
            PropertyInfo p = t.GetProperty(name, BindingFlags.Public | BindingFlags.Instance);
            if (p != null && p.CanWrite) { p.SetValue(boxed, value, null); return true; }
            FieldInfo f = t.GetField(name, BindingFlags.Public | BindingFlags.Instance);
            if (f != null) { f.SetValue(boxed, value); return true; }
            return false;
        }

        // ------------------------------------------------------------------ JSON report

        sealed class AssetRow
        {
            public string Path;
            public string Type;
            public ulong Size;
        }

        static string ReportJson(BuildReport report, Args a, BuildTarget target, string output, string location,
            string[] scenes, DateTime started, string profilePath)
        {
            BuildSummary s = report.summary;
            var assets = new Dictionary<string, AssetRow>();
            var byType = new Dictionary<string, ulong>();
            var byFile = new Dictionary<string, ulong>();
            ulong packedTotal = 0;

            PackedAssets[] packed = null;
            try { packed = report.packedAssets; } catch (Exception) { packed = null; }
            if (packed != null)
            {
                foreach (PackedAssets pa in packed)
                {
                    string file = pa.shortPath ?? "";
                    foreach (PackedAssetInfo info in pa.contents)
                    {
                        string typeName = info.type != null ? info.type.Name : "Unknown";
                        string src = string.IsNullOrEmpty(info.sourceAssetPath) ? "(built-in / generated)" : info.sourceAssetPath;
                        string key = src + "|" + typeName;
                        AssetRow row;
                        if (!assets.TryGetValue(key, out row))
                        {
                            row = new AssetRow { Path = src, Type = typeName };
                            assets[key] = row;
                        }
                        row.Size += info.packedSize;
                        ulong cur;
                        byType.TryGetValue(typeName, out cur);
                        byType[typeName] = cur + info.packedSize;
                        byFile.TryGetValue(file, out cur);
                        byFile[file] = cur + info.packedSize;
                        packedTotal += info.packedSize;
                    }
                }
            }

            var messages = new List<KeyValuePair<string, string>>();
            foreach (BuildStep step in report.steps)
            {
                foreach (BuildStepMessage msg in step.messages)
                {
                    if (msg.type == LogType.Error || msg.type == LogType.Exception || msg.type == LogType.Assert || msg.type == LogType.Warning)
                    {
                        if (messages.Count >= 100) break;
                        messages.Add(new KeyValuePair<string, string>(msg.type == LogType.Warning ? "warning" : "error", msg.content));
                    }
                }
            }

            var sb = new StringBuilder(4096);
            sb.Append("{\n");
            Prop(sb, "schema", "vice-unity-build-report/1"); sb.Append(",\n");
            Prop(sb, "helperVersion", HelperVersion); sb.Append(",\n");
            Prop(sb, "unityVersion", Application.unityVersion); sb.Append(",\n");
            Prop(sb, "productName", PlayerSettings.productName); sb.Append(",\n");
            Prop(sb, "companyName", PlayerSettings.companyName); sb.Append(",\n");
            Prop(sb, "version", PlayerSettings.bundleVersion); sb.Append(",\n");
            Prop(sb, "viceTarget", a.Target ?? ""); sb.Append(",\n");
            Prop(sb, "buildTarget", target.ToString()); sb.Append(",\n");
            Prop(sb, "buildProfile", profilePath ?? ""); sb.Append(",\n");
            sb.Append("  \"development\": ").Append(a.Development ? "true" : "false").Append(",\n");
            Prop(sb, "outputDir", output); sb.Append(",\n");
            Prop(sb, "outputPath", location); sb.Append(",\n");
            sb.Append("  \"scenes\": [");
            for (int i = 0; i < scenes.Length; i++) { if (i > 0) sb.Append(", "); Str(sb, scenes[i]); }
            sb.Append("],\n");

            sb.Append("  \"summary\": {\n");
            sb.Append("    "); Prop(sb, "result", s.result.ToString(), false); sb.Append(",\n");
            sb.Append("    "); Prop(sb, "platform", s.platform.ToString(), false); sb.Append(",\n");
            sb.Append("    \"totalSize\": ").Append(s.totalSize.ToString(CultureInfo.InvariantCulture)).Append(",\n");
            sb.Append("    \"totalTimeSec\": ").Append(s.totalTime.TotalSeconds.ToString("0.###", CultureInfo.InvariantCulture)).Append(",\n");
            sb.Append("    \"totalErrors\": ").Append(s.totalErrors.ToString(CultureInfo.InvariantCulture)).Append(",\n");
            sb.Append("    \"totalWarnings\": ").Append(s.totalWarnings.ToString(CultureInfo.InvariantCulture)).Append(",\n");
            sb.Append("    "); Prop(sb, "buildStartedAt", s.buildStartedAt.ToUniversalTime().ToString("o", CultureInfo.InvariantCulture), false); sb.Append(",\n");
            sb.Append("    "); Prop(sb, "buildEndedAt", s.buildEndedAt.ToUniversalTime().ToString("o", CultureInfo.InvariantCulture), false); sb.Append(",\n");
            sb.Append("    \"packedAssetsSize\": ").Append(packedTotal.ToString(CultureInfo.InvariantCulture)).Append("\n");
            sb.Append("  },\n");

            sb.Append("  \"sizeByType\": [");
            bool first = true;
            foreach (var kv in byType.OrderByDescending(k => k.Value))
            {
                sb.Append(first ? "\n    " : ",\n    "); first = false;
                sb.Append("{ "); Prop(sb, "type", kv.Key, false); sb.Append(", \"size\": ").Append(kv.Value.ToString(CultureInfo.InvariantCulture)).Append(" }");
            }
            sb.Append(first ? "],\n" : "\n  ],\n");

            sb.Append("  \"sizeByFile\": [");
            first = true;
            foreach (var kv in byFile.OrderByDescending(k => k.Value))
            {
                sb.Append(first ? "\n    " : ",\n    "); first = false;
                sb.Append("{ "); Prop(sb, "file", kv.Key, false); sb.Append(", \"size\": ").Append(kv.Value.ToString(CultureInfo.InvariantCulture)).Append(" }");
            }
            sb.Append(first ? "],\n" : "\n  ],\n");

            sb.Append("  \"topAssets\": [");
            first = true;
            foreach (AssetRow row in assets.Values.OrderByDescending(r => r.Size).Take(50))
            {
                sb.Append(first ? "\n    " : ",\n    "); first = false;
                sb.Append("{ "); Prop(sb, "path", row.Path, false); sb.Append(", "); Prop(sb, "type", row.Type, false);
                sb.Append(", \"size\": ").Append(row.Size.ToString(CultureInfo.InvariantCulture)).Append(" }");
            }
            sb.Append(first ? "],\n" : "\n  ],\n");

            sb.Append("  \"messages\": [");
            first = true;
            foreach (var kv in messages)
            {
                sb.Append(first ? "\n    " : ",\n    "); first = false;
                sb.Append("{ "); Prop(sb, "type", kv.Key, false); sb.Append(", "); Prop(sb, "text", kv.Value, false); sb.Append(" }");
            }
            sb.Append(first ? "],\n" : "\n  ],\n");
            Prop(sb, "writtenAt", DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture)); sb.Append(",\n");
            sb.Append("  \"helperSeconds\": ").Append((DateTime.UtcNow - started).TotalSeconds.ToString("0.###", CultureInfo.InvariantCulture)).Append("\n");
            sb.Append("}\n");
            return sb.ToString();
        }

        static void Prop(StringBuilder sb, string name, string value, bool indent = true)
        {
            if (indent) sb.Append("  ");
            Str(sb, name);
            sb.Append(": ");
            Str(sb, value);
        }

        static void Str(StringBuilder sb, string s)
        {
            sb.Append('"');
            if (s != null)
            {
                foreach (char c in s)
                {
                    switch (c)
                    {
                        case '"': sb.Append("\\\""); break;
                        case '\\': sb.Append("\\\\"); break;
                        case '\n': sb.Append("\\n"); break;
                        case '\r': sb.Append("\\r"); break;
                        case '\t': sb.Append("\\t"); break;
                        default:
                            if (c < 0x20) sb.Append("\\u").Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
                            else sb.Append(c);
                            break;
                    }
                }
            }
            sb.Append('"');
        }
    }
}
