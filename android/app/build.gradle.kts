plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "io.github.goofery2735.applemusicremote"
    compileSdk = 36

    defaultConfig {
        applicationId = "io.github.goofery2735.applemusicremote"
        minSdk = 26
        targetSdk = 34
        versionCode = 2
        versionName = "2.0"
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    sourceSets["main"].assets.srcDir(layout.buildDirectory.dir("generated/assets"))
}

dependencies {
}

val copyClient by tasks.registering(Copy::class) {
    from(rootProject.file("../client")) {
        // The romanise worker always loads these dictionaries from the PC (see
        // romanizationWorker in app.js), so bundling them only bloated the APK by ~18 MB.
        exclude("vendor/**")
    }
    into(layout.buildDirectory.dir("generated/assets"))
}

tasks.named("preBuild").configure {
    dependsOn(copyClient)
}
