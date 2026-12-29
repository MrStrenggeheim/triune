// Modified for Triune.
import com.google.gson.stream.JsonReader
import com.google.gson.stream.JsonToken
import org.gradle.api.tasks.Exec
import org.gradle.api.tasks.Sync
import java.net.URI
import java.nio.file.Files
import java.util.Properties
import java.util.concurrent.TimeUnit

plugins {
    alias(libs.plugins.android.application)
}

val repositoryRoot = rootProject.projectDir.parentFile.parentFile
val mobileSite = repositoryRoot.resolve("web/platform-assets/mobile-site.json")
val sitePresent =
    mobileSite.isFile &&
        listOf(mobileSite, mobileSite.parentFile, mobileSite.parentFile.parentFile)
            .none { Files.isSymbolicLink(it.toPath()) }

// Require the single public setting before reading any signing material.
fun hasPublicSite(file: File): Boolean {
    val base =
        try {
            JsonReader(file.reader()).use {
                it.beginObject()
                if (it.nextName() != "baseURL" || it.peek() != JsonToken.STRING) return false
                val value = it.nextString()
                it.endObject()
                if (it.peek() != JsonToken.END_DOCUMENT) return false
                value
            }
        } catch (_: Exception) {
            return false
        }
    if (base.length > "https://".length + 253 + "/triune".length) return false
    val label = "[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?"
    val site = Regex("""https://((?:$label\.)+[A-Za-z]{2,63})/triune""")
    val host = site.matchEntire(base)?.groupValues?.get(1) ?: return false
    val suffix = host.substringAfterLast('.').lowercase()
    val reserved =
        setOf(
            "alt",
            "arpa",
            "example",
            "home",
            "internal",
            "invalid",
            "lan",
            "local",
            "localhost",
            "onion",
            "test",
        )
    return suffix !in reserved
}

// Signing requires an explicit request even on a workstation with keys installed.
val signRelease = providers.gradleProperty("triuneSignRelease").orNull == "true"
if (signRelease) {
    require(sitePresent && hasPublicSite(mobileSite)) {
        "Configure a public HTTPS baseURL in web/platform-assets/mobile-site.json before signing."
    }
}
val keystoreProps =
    Properties().apply {
        val file = rootProject.file("keystore.properties")
        if (signRelease && file.exists()) file.inputStream().use { load(it) }
    }

fun signingValue(
    propKey: String,
    envKey: String,
): String =
    requireNotNull(
        (keystoreProps.getProperty(propKey) ?: System.getenv(envKey))?.ifBlank { null },
    ) {
        "Missing Triune upload key property $propKey"
    }

// Version is overridable at build time so release builds can be stamped without
// editing this file: ./gradlew bundleRelease -PversionCode=10 -PversionName=0.2.0
// The defaults below apply to local and debug builds.
fun buildProperty(key: String): String? =
    (project.findProperty(key) as? String)?.takeIf { it.isNotBlank() }

val triuneAppId = "io.github.mrstrenggeheim.triune.android"
val appVersionCode = buildProperty("versionCode")?.toInt() ?: 1
require(appVersionCode in 1..2100000000) { "Android versionCode must be in 1..2100000000." }
val appVersionName = buildProperty("versionName") ?: "0.2.0"

// Workspace OAuth is opt-in. The manifest needs a syntactically valid scheme even
// when the workspace receiver is disabled.
val databricksOAuthClientId = buildProperty("databricksOAuthClientId").orEmpty()
val databricksOAuthRedirectUrl = buildProperty("databricksOAuthRedirectUrl").orEmpty()
val workspaceEnabled = databricksOAuthClientId.isNotEmpty()
require(workspaceEnabled == databricksOAuthRedirectUrl.isNotEmpty()) {
    "Supply both the registered Databricks public client ID and its redirect URL, or neither."
}
val privateRedirect = "$triuneAppId://mobile-redirect"
val databricksOAuthRedirectUri = URI(databricksOAuthRedirectUrl.ifEmpty { privateRedirect })
if (workspaceEnabled) {
    require(databricksOAuthClientId.none { it.isWhitespace() || it.isISOControl() })
    with(databricksOAuthRedirectUri) {
        require(
            databricksOAuthRedirectUrl == privateRedirect ||
                (
                    scheme == "https" && !host.isNullOrBlank() && !path.isNullOrBlank() &&
                        port in listOf(-1, 443) && rawUserInfo == null &&
                        rawQuery == null && rawFragment == null
                ),
        ) { "Use the registered Android private callback or an HTTPS app link with a path." }
    }
}

fun quotedBuildConfig(value: String): String =
    "\"${value.replace("\\", "\\\\").replace("\"", "\\\"")}\""

// Copy verbatim from the checkout so every APK and bundle carries the same notices.
val distributionAssets = layout.buildDirectory.dir("generated/triuneAssets")
val stageDistributionLicenses =
    tasks.register<Sync>("stageDistributionLicenses") {
        if (sitePresent) from(mobileSite)
        from(repositoryRoot) {
            include("LICENSE", "NOTICE", "LICENSING.md", "MODIFICATIONS.md", "LICENSES/**")
            into("legal")
        }
        listOf(
            repositoryRoot.resolve("LICENSE"),
            repositoryRoot.resolve("NOTICE"),
            repositoryRoot.resolve("LICENSING.md"),
            repositoryRoot.resolve("MODIFICATIONS.md"),
            repositoryRoot.resolve("LICENSES/Apache-2.0.txt"),
            repositoryRoot.resolve("LICENSES/Bundled-notices.txt"),
            repositoryRoot.resolve("LICENSES/PolyForm-Noncommercial-1.0.0.txt"),
            repositoryRoot.resolve("LICENSES/Triune-changes.txt"),
        ).forEach { inputs.file(it) }
        into(distributionAssets)
    }

android {
    namespace = triuneAppId
    sourceSets.getByName("main").assets.directories += distributionAssets.get().asFile.absolutePath
    compileSdk = 37

    defaultConfig {
        applicationId = triuneAppId
        minSdk = 28
        targetSdk = 36
        versionCode = appVersionCode
        versionName = appVersionName
        buildConfigField(
            "String",
            "DATABRICKS_OAUTH_CLIENT_ID",
            quotedBuildConfig(databricksOAuthClientId),
        )
        buildConfigField(
            "String",
            "DATABRICKS_OAUTH_REDIRECT_URL",
            quotedBuildConfig(databricksOAuthRedirectUrl),
        )
        manifestPlaceholders["workspaceEnabled"] = workspaceEnabled.toString()
        manifestPlaceholders["databricksOAuthRedirectScheme"] =
            databricksOAuthRedirectUri.scheme
        manifestPlaceholders["databricksOAuthRedirectHost"] =
            databricksOAuthRedirectUri.host
        manifestPlaceholders["databricksOAuthRedirectPath"] =
            databricksOAuthRedirectUri.path
        manifestPlaceholders["databricksOAuthRedirectAutoVerify"] =
            (databricksOAuthRedirectUri.scheme == "https").toString()

        // Instrumented (androidTest) runner — required for UI Automator / Espresso
        // screenshot tests. Mirrors the androidx.test stable line pinned below.
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    signingConfigs {
        if (signRelease) {
            create("release") {
                storeFile = rootProject.file(signingValue("storeFile", "TRIUNE_KEYSTORE_FILE"))
                storePassword = signingValue("storePassword", "TRIUNE_KEYSTORE_PASSWORD")
                keyAlias = signingValue("keyAlias", "TRIUNE_KEY_ALIAS")
                keyPassword = signingValue("keyPassword", "TRIUNE_KEY_PASSWORD")
            }
        }
    }

    buildTypes {
        debug {
            buildConfigField("boolean", "STORE_RELEASE", "false")
        }
        release {
            buildConfigField("boolean", "STORE_RELEASE", "true")
            manifestPlaceholders["workspaceEnabled"] = "false"
            buildConfigField("String", "DATABRICKS_OAUTH_CLIENT_ID", quotedBuildConfig(""))
            buildConfigField("String", "DATABRICKS_OAUTH_REDIRECT_URL", quotedBuildConfig(""))
            signingConfig = signingConfigs.findByName("release")
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
        }
    }

    buildFeatures {
        buildConfig = true // for BuildConfig.DEBUG (gates authLog + WebView remote debugging)
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    // AGP 9 has built-in Kotlin support; the jvmTarget is derived from the
    // Java 17 sourceCompatibility/targetCompatibility settings above.

    testOptions {
        unitTests {
            // Robolectric needs the module's resources (channel name, plurals).
            isIncludeAndroidResources = true
            // Robolectric's Java 17+ setup requires access to internal JDK APIs.
            // https://robolectric.org/getting-started/#running-with-java-17-and-higher
            all {
                it.jvmArgs(
                    "--add-opens=java.base/java.lang=ALL-UNNAMED",
                    "--add-opens=java.base/java.util=ALL-UNNAMED",
                    "--add-opens=java.base/java.io=ALL-UNNAMED",
                    "--add-opens=java.base/java.net=ALL-UNNAMED",
                    "--add-opens=java.base/java.security=ALL-UNNAMED",
                    "--add-opens=java.base/java.text=ALL-UNNAMED",
                    "--add-opens=java.base/jdk.internal.access=ALL-UNNAMED",
                    "--add-opens=java.desktop/java.awt.font=ALL-UNNAMED",
                    "--add-opens=jdk.compiler/com.sun.tools.javac.api=ALL-UNNAMED",
                )
            }
        }
    }
}

tasks.named("preBuild").configure { dependsOn(stageDistributionLicenses) }

dependencies {
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.activity)
    implementation(libs.androidx.appcompat)
    implementation(libs.androidx.browser)
    implementation(libs.androidx.webkit)
    testImplementation(libs.junit)
    testImplementation(libs.robolectric)
    testImplementation(libs.androidx.test.core)

    // Run the synthetic Debug preview only through recordScreenshots.
    androidTestImplementation(libs.androidx.test.runner)
    androidTestImplementation(libs.androidx.test.rules)
    androidTestImplementation(libs.androidx.test.ext.junit)
    androidTestImplementation(libs.espresso.core)
    androidTestImplementation(libs.uiautomator)
}

// Resolve the SDK's adb only when a device task runs.
val adbPath = androidComponents.sdkComponents.adb.map { it.asFile.absolutePath }

tasks.register<Exec>("listDevices") {
    description = "List attached Android devices/emulators"
    group = "install"
    doFirst { commandLine(adbPath.get(), "devices", "-l") }
}

tasks.register("runDebug") {
    description = "Install and launch the debug APK on a device/emulator"
    group = "install"
    dependsOn("installDebug")
    doLast {
        ProcessBuilder(
            adbPath.get(),
            "shell",
            "am",
            "start",
            "-n",
            "$triuneAppId/.MainActivity",
        ).inheritIO().start().waitFor()
    }
}

tasks.register<Exec>("reverseProxy") {
    description = "Forward local port 8000 to the Android device/emulator (adb reverse)"
    group = "install"
    doFirst { commandLine(adbPath.get(), "reverse", "tcp:8000", "tcp:8000") }
}

// Assemble only. AGP's install tasks can target every connected device.
tasks.register("recordScreenshots") {
    description = "Capture synthetic Debug previews on a dedicated Android emulator"
    group = "verification"
    dependsOn("assembleDebug", "assembleDebugAndroidTest")
    val emulator = providers.gradleProperty("screenshotEmulator")
    val buildDir = layout.buildDirectory
    val python = repositoryRoot.resolve(".venv/bin/python")
    val review = repositoryRoot.resolve("deploy/mobile-review/review.py")

    doLast {
        val serial = emulator.orNull.orEmpty()
        require(serial.matches(Regex("emulator-[0-9]+"))) {
            "Select a fresh disposable emulator with -PscreenshotEmulator=emulator-<number>"
        }
        check(python.canExecute() && review.isFile) { "Sync the project .venv for mobile review" }
        val output = temporaryDir.resolve("adb.log")

        fun adb(vararg args: String): String {
            val command =
                ProcessBuilder(adbPath.get(), "-s", serial, *args)
                    .redirectErrorStream(true)
                    .redirectOutput(output)
                    .start()
            if (!command.waitFor(90, TimeUnit.SECONDS)) {
                command.destroyForcibly()
                error("Timed out running adb ${args.first()}")
            }
            val result = output.readText().trim()
            check(command.exitValue() == 0) { "adb ${args.first()} failed: $result" }
            return result
        }

        check(adb("shell", "getprop", "ro.kernel.qemu") == "1") { "Emulator required" }
        check(adb("shell", "pm", "list", "packages", "-u", triuneAppId).isEmpty()) {
            "Use a fresh emulator without Triune or its test package"
        }
        val apk = buildDir.dir("outputs/apk").get().asFile

        fun install(
            name: String,
            path: String,
        ): AutoCloseable {
            // -R refuses replacement even if another install raced the preflight.
            val result = adb("install", "-t", "-R", apk.resolve(path).absolutePath)
            check(result.endsWith("Success")) { "Install failed for $name: $result" }
            return AutoCloseable { adb("uninstall", name) }
        }

        fun capture(port: Int) {
            val result =
                adb(
                    "shell",
                    "am",
                    "instrument",
                    "-w",
                    "-e",
                    "class",
                    "$triuneAppId.ScreenshotTest",
                    "-e",
                    "previewPort",
                    port.toString(),
                    "$triuneAppId.test/androidx.test.runner.AndroidJUnitRunner",
                )
            check("OK (1 test)" in result) { "Preview test failed: $result" }
            val source = "/sdcard/Android/data/$triuneAppId/files/preview-screenshots"
            val previews = buildDir.dir("preview-screenshots").get().asFile
            previews.mkdirs()
            val run = Files.createTempDirectory(previews.toPath(), "debug-").toFile()
            for (file in listOf("01-setup.png", "02-chat.png")) {
                val target = run.resolve(file)
                adb("pull", "$source/$file", target.absolutePath)
                check(target.length() > 0) { "Missing preview $file" }
            }
            logger.lifecycle("Synthetic Debug previews saved in $run")
        }

        // Only accept the address printed after our own fixture binds its socket.
        val log = temporaryDir.resolve("review.log")
        val server =
            ProcessBuilder(python.absolutePath, "-IB", review.absolutePath)
                .directory(repositoryRoot)
                .apply {
                    environment().clear()
                    environment()["HOME"] = temporaryDir.absolutePath
                    environment()["PATH"] = "/usr/bin:/bin"
                }.redirectErrorStream(true)
                .redirectOutput(log)
                .start()
        try {
            val address = Regex("Triune synthetic demo · open http://127[.]0[.]0[.]1:([0-9]+)/")
            val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(30)
            while (server.isAlive && log.length() == 0L && System.nanoTime() < deadline) {
                Thread.sleep(100)
            }
            val port =
                address
                    .find(log.readText())
                    ?.groupValues
                    ?.get(1)
                    ?.toInt()
            check(server.isAlive && port != null && port in 10000..65535) {
                "Isolated mobile demo failed to start. Check the compiled SPA and $log"
            }
            val socket = "tcp:$port"
            adb("reverse", "--no-rebind", socket, socket)
            try {
                install(triuneAppId, "debug/app-debug.apk").use {
                    val testApk = "androidTest/debug/app-debug-androidTest.apk"
                    install("$triuneAppId.test", testApk).use {
                        check(server.isAlive) { "Mobile demo exited before capture" }
                        capture(port)
                    }
                }
            } finally {
                adb("reverse", "--remove", socket)
            }
        } finally {
            server.destroy()
            if (!server.waitFor(5, TimeUnit.SECONDS)) server.destroyForcibly()
        }
    }
}
