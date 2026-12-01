// Shared conventions for every module: JDK 21 toolchain, strict Kotlin, JUnit 5.
plugins {
    id("org.jetbrains.kotlin.jvm")
}

group = "payment"
version = "0.1.0-SNAPSHOT"

repositories { mavenCentral() }

kotlin {
    jvmToolchain(21)
    compilerOptions {
        freeCompilerArgs.addAll("-Xjsr305=strict")
        allWarningsAsErrors.set(false)
    }
}

val libs = versionCatalogs.named("libs")

dependencies {
    "testImplementation"(platform("org.junit:junit-bom:5.12.2"))
    "testImplementation"("org.junit.jupiter:junit-jupiter")
    "testRuntimeOnly"("org.junit.platform:junit-platform-launcher")
    "testImplementation"(libs.findLibrary("kotest-assertions").get())
    "testImplementation"(libs.findLibrary("mockk").get())
}

tasks.withType<Test>().configureEach {
    useJUnitPlatform { excludeTags("sandbox") }
    testLogging { events("failed"); exceptionFormat = org.gradle.api.tasks.testing.logging.TestExceptionFormat.FULL }
}

// Dev convenience: auto-detect Colima's Docker socket for Testcontainers when DOCKER_HOST isn't set.
val colimaSocket = File(System.getProperty("user.home"), ".colima/default/docker.sock")
if (System.getenv("DOCKER_HOST") == null && colimaSocket.exists()) {
    tasks.withType<Test>().configureEach {
        environment("DOCKER_HOST", "unix://${colimaSocket.absolutePath}")
        environment("TESTCONTAINERS_DOCKER_SOCKET_OVERRIDE", "/var/run/docker.sock")
        environment("TESTCONTAINERS_RYUK_DISABLED", "true")
    }
}
