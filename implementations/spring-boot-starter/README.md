# Ashurbanipal Spring Boot starter

A read-only database browser for your Spring Boot app. Part of [Ashurbanipal](https://github.com/mt-empty/ashurbanipal).

Requires Java 17+, Spring Boot 4.0.9+ and, in Kotlin apps, Kotlin 2.2+.

## Install

Gradle:

```kotlin
implementation("io.github.mt-empty:ashurbanipal-spring-boot-starter:0.19.0")
```

Maven:

```xml
<dependency>
  <groupId>io.github.mt-empty</groupId>
  <artifactId>ashurbanipal-spring-boot-starter</artifactId>
  <version>0.19.0</version>
</dependency>
```

Your app needs `spring-boot-starter-web`, a `DataSource` bean and a JDBC driver.

## Quick start

Add this to `application.yml`:

```yaml
ashurbanipal:
  enabled: true
```

Start your app and open `http://localhost:8080/__ashurbanipal`. The default backend is Postgres.

## Turn it on

`enabled` defaults to `false`. To read it from an environment variable:

```yaml
ashurbanipal:
  enabled: ${ASHURBANIPAL_ENABLED:false}
```

## Add auth

Ashurbanipal has no login. Anyone who can reach `/__ashurbanipal` can read every table your app's database user can read. Add your own auth in front of the viewer. With Spring Security:

```kotlin
@Value("\${ashurbanipal.base-path:/__ashurbanipal}")
lateinit var basePath: String

http.authorizeHttpRequests {
    it.requestMatchers("$basePath/**").hasRole("ADMIN")
}
```

To show fewer tables or keep its queries off your app's connections, give the viewer its own `DataSource` (`data-source-bean`) and database user.

## Response headers

If your service sends a `Content-Security-Policy`, allow inline scripts and inline styles on the viewer's path. If it sends CORS headers, leave them off the viewer's path.

## MySQL, MariaDB, or SQLite

Set the backend on a source. `mysql` covers MariaDB too:

```yaml
ashurbanipal:
  enabled: true
  sources:
    - name: primary
      backend: mysql   # or sqlite
```

Add the driver yourself, for example `com.mysql:mysql-connector-j`, `org.mariadb.jdbc:mariadb-java-client`, or `org.xerial:sqlite-jdbc`.

## More than one database

List each source. The first one is the default. If your app has more than one `DataSource` bean, name the bean for each source:

```yaml
ashurbanipal:
  enabled: true
  sources:
    - name: orders
      data-source-bean: ordersDataSource
    - name: billing
      data-source-bean: billingDataSource
```

## Configuration

Set these under `ashurbanipal:`:

| Option | Default | What it does |
|--------|---------|--------------|
| `enabled` | `false` | Turns the viewer on. |
| `base-path` | `/__ashurbanipal` | Where the viewer is served. |
| `limits.default-page-size` | `50` | Rows per page when the request doesn't say. |
| `limits.max-page-size` | `100` | The most rows a page can have. |
| `limits.query-timeout-secs` | `5` | How long one query may run, in seconds. |
| `allowed-hosts` | empty (no check) | Host names the viewer answers to, as `name` or `name:port`. Other hosts get a 404. |
| `disable-page-compression` | `false` | Sends the UI page uncompressed, even when the browser accepts gzip. |
| `instance` | none | This service's `name` and `label`. |
| `siblings` | none | Other services to show. Each has `name` and `base-url`, and optionally `health-path` and `label`. Without `health-path` it is listed but not checked. |
| `sources` | one Postgres source | Databases to browse. Each has a `name`, a `backend` (`postgres`, `mysql` or `sqlite`) and an optional `data-source-bean`. |

```yaml
ashurbanipal:
  enabled: true
  allowed-hosts: [localhost]
  instance:
    name: orders
    label: dev
  siblings:
    - name: billing
      base-url: https://billing.dev.example.com
      health-path: /health
      label: dev
```

## See also

- [Live demo](https://mt-empty.github.io/ashurbanipal/demo/live/)
